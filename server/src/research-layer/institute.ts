// Institutional Research Engine.
//
// Deterministic quantitative layer over rows already stored in the Space:
// indicator observations, Nasdaq daily prices, SEC XBRL facts, ALFRED
// vintages, provider/operation logs. No external calls, no LLM-generated
// statistics: every number below is computed by code from stored rows and
// stored as an immutable run snapshot. Methodology and dataset catalogs
// summarize published institutional practice with source links; they are
// reference material, not copied report formats.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { INSTRUMENTS, SERIES_CATALOG, seriesPk } from "../providers";
import * as schema from "../schema";
import { invalidate } from "../invalidate";
import { loadNormalizedFinancials, mean, median, percentileRank, stdev, type Point } from "../history";
import { snapshotVersion } from "../versions";

// ---------------------------------------------------------------------------
// Small statistics toolkit (OLS, probit IRLS, PCA power iteration, NW SE)
// ---------------------------------------------------------------------------

const fin = (x: number | null | undefined): x is number =>
  x !== null && x !== undefined && Number.isFinite(x);
const r2 = (x: number | null, d = 2): number | null =>
  fin(x) ? Math.round(x * 10 ** d) / 10 ** d : null;
const fmt = (x: number | null, d = 2): string =>
  fin(x) ? x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
const fmtS = (x: number | null, d = 2): string => (fin(x) ? `${x >= 0 ? "+" : ""}${fmt(x, d)}` : "—");

export function corr(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 8) return null;
  const mx = mean(xs.slice(0, n)) ?? 0;
  const my = mean(ys.slice(0, n)) ?? 0;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] ?? 0) - mx, dy = (ys[i] ?? 0) - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

interface OlsResult {
  n: number; intercept: number; slopes: number[]; rSquared: number | null;
  residuals: number[]; dw: number | null; residAutocorr1: number | null;
}

function invertMatrix(aIn: number[][]): number[][] | null {
  const n = aIn.length;
  const a = aIn.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let rI = col + 1; rI < n; rI += 1) if (Math.abs(a[rI]?.[col] ?? 0) > Math.abs(a[pivot]?.[col] ?? 0)) pivot = rI;
    if (Math.abs(a[pivot]?.[col] ?? 0) < 1e-12) return null;
    const tmp = a[col]; a[col] = a[pivot] as number[]; a[pivot] = tmp as number[];
    const div = a[col]?.[col] ?? 1;
    a[col] = (a[col] as number[]).map((v) => v / div);
    for (let rI = 0; rI < n; rI += 1) {
      if (rI === col) continue;
      const factor = a[rI]?.[col] ?? 0;
      if (factor !== 0) a[rI] = (a[rI] as number[]).map((v, j) => v - factor * ((a[col] as number[])[j] ?? 0));
    }
  }
  return a.map((row) => row.slice(n));
}

/** OLS with intercept. X rows are regressor vectors (no constant column). */
export function ols(y: number[], X: number[][]): OlsResult | null {
  const n = y.length;
  const k = (X[0]?.length ?? 0) + 1;
  if (n < k + 5) return null;
  const Z = X.map((row) => [1, ...row]);
  const ztz = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => Z.reduce((s, row) => s + (row[i] ?? 0) * (row[j] ?? 0), 0)));
  const zty = Array.from({ length: k }, (_, i) => Z.reduce((s, row, t) => s + (row[i] ?? 0) * (y[t] ?? 0), 0));
  const inv = invertMatrix(ztz);
  if (!inv) return null;
  const beta = inv.map((row) => row.reduce((s, v, j) => s + v * (zty[j] ?? 0), 0));
  const residuals = y.map((v, t) => v - (Z[t] as number[]).reduce((s, zv, j) => s + zv * (beta[j] ?? 0), 0));
  const my = mean(y) ?? 0;
  const sst = y.reduce((s, v) => s + (v - my) ** 2, 0);
  const sse = residuals.reduce((s, v) => s + v * v, 0);
  let dwNum = 0;
  for (let t = 1; t < n; t += 1) dwNum += ((residuals[t] ?? 0) - (residuals[t - 1] ?? 0)) ** 2;
  return {
    n,
    intercept: beta[0] ?? 0,
    slopes: beta.slice(1),
    rSquared: sst > 0 ? 1 - sse / sst : null,
    residuals,
    dw: sse > 0 ? dwNum / sse : null,
    residAutocorr1: corr(residuals.slice(0, -1), residuals.slice(1)),
  };
}

/** Newey–West t-stat for the slope of a simple regression (Bartlett kernel). */
export function nwSlopeT(y: number[], x: number[], lag: number): { slope: number; t: number | null } | null {
  const fit = ols(y, x.map((v) => [v]));
  if (!fit) return null;
  const n = y.length;
  const mx = mean(x) ?? 0;
  const sxx = x.reduce((s, v) => s + (v - mx) ** 2, 0);
  if (sxx <= 0) return null;
  const scores = x.map((v, t) => (v - mx) * (fit.residuals[t] ?? 0));
  let meat = scores.reduce((s, v) => s + v * v, 0);
  for (let l = 1; l <= Math.min(lag, n - 2); l += 1) {
    const w = 1 - l / (lag + 1);
    let cov = 0;
    for (let t = l; t < n; t += 1) cov += (scores[t] ?? 0) * (scores[t - l] ?? 0);
    meat += 2 * w * cov;
  }
  const varSlope = meat / (sxx * sxx);
  return { slope: fit.slopes[0] ?? 0, t: varSlope > 0 ? (fit.slopes[0] ?? 0) / Math.sqrt(varSlope) : null };
}

export function normCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const upper = 1 - Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * poly;
  return z >= 0 ? upper : 1 - upper;
}
const normPdf = (z: number) => Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI);

/** Probit by IRLS (single regressor + intercept). */
export function probit(y: number[], x: number[]): { alpha: number; beta: number; n: number; auc: number | null; brier: number | null; baseBrier: number | null } | null {
  const n = y.length;
  if (n < 60 || !y.some((v) => v === 1)) return null;
  let a = -0.5, b = 0;
  for (let iter = 0; iter < 60; iter += 1) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let t = 0; t < n; t += 1) {
      const eta = a + b * (x[t] ?? 0);
      const p = Math.min(0.999999, Math.max(1e-9, normCdf(eta)));
      const phi = normPdf(eta);
      const w = (phi * phi) / (p * (1 - p));
      const score = ((y[t] ?? 0) - p) * phi / (p * (1 - p));
      g0 += score; g1 += score * (x[t] ?? 0);
      h00 += w; h01 += w * (x[t] ?? 0); h11 += w * (x[t] ?? 0) ** 2;
    }
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) return null;
    const da = (h11 * g0 - h01 * g1) / det;
    const db = (h00 * g1 - h01 * g0) / det;
    a += da; b += db;
    if (Math.abs(da) < 1e-10 && Math.abs(db) < 1e-10) break;
  }
  const probs = x.map((v) => normCdf(a + b * v));
  const pos = probs.filter((_, t) => y[t] === 1);
  const neg = probs.filter((_, t) => y[t] === 0);
  let wins = 0;
  for (const p of pos) for (const q of neg) wins += p > q ? 1 : p === q ? 0.5 : 0;
  const base = mean(y) ?? 0;
  return {
    alpha: a, beta: b, n,
    auc: pos.length && neg.length ? wins / (pos.length * neg.length) : null,
    brier: mean(probs.map((p, t) => (p - (y[t] ?? 0)) ** 2)),
    baseBrier: mean(y.map((v) => (base - v) ** 2)),
  };
}

/** Largest eigenvalue + eigenvector of a symmetric matrix (power iteration). */
export function topEigen(m: number[][]): { value: number; vector: number[] } {
  const n = m.length;
  let v = Array.from({ length: n }, () => 1 / Math.sqrt(n));
  for (let iter = 0; iter < 300; iter += 1) {
    const w = m.map((row) => row.reduce((s, cell, j) => s + cell * (v[j] ?? 0), 0));
    const norm = Math.sqrt(w.reduce((s, x) => s + x * x, 0)) || 1;
    const next = w.map((x) => x / norm);
    const delta = Math.max(...next.map((x, j) => Math.abs(x - (v[j] ?? 0))));
    v = next;
    if (delta < 1e-10) break;
  }
  const mv = m.map((row) => row.reduce((s, cell, j) => s + cell * (v[j] ?? 0), 0));
  return { value: v.reduce((s, x, j) => s + x * (mv[j] ?? 0), 0), vector: v };
}

// ---------------------------------------------------------------------------
// Series loading / transforms
// ---------------------------------------------------------------------------

async function loadSeries(ctx: Ctx, pks: string[]): Promise<Map<string, Point[]>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      seriesPk: schema.indicatorObservations.seriesPk,
      periodDate: schema.indicatorObservations.periodDate,
      value: schema.indicatorObservations.value,
    })
    .from(schema.indicatorObservations)
    .where(inArray(schema.indicatorObservations.seriesPk, pks))
    .orderBy(asc(schema.indicatorObservations.periodDate));
  const out = new Map<string, Point[]>(pks.map((pk) => [pk, []]));
  for (const row of rows) out.get(row.seriesPk)?.push({ date: row.periodDate, value: row.value });
  return out;
}

const monthKey = (date: string) => date.slice(0, 7);
function monthlyLast(points: Point[]): Point[] {
  const byMonth = new Map<string, Point>();
  for (const p of points) byMonth.set(monthKey(p.date), { date: `${monthKey(p.date)}-01`, value: p.value });
  return [...byMonth.values()].sort((a, b) => a.date.localeCompare(b.date));
}
function monthlyAvg(points: Point[]): Point[] {
  const acc = new Map<string, { sum: number; n: number }>();
  for (const p of points) {
    const cur = acc.get(monthKey(p.date)) ?? { sum: 0, n: 0 };
    cur.sum += p.value; cur.n += 1;
    acc.set(monthKey(p.date), cur);
  }
  return [...acc.entries()].sort().map(([k, v]) => ({ date: `${k}-01`, value: v.sum / v.n }));
}
const toMap = (points: Point[]) => new Map(points.map((p) => [p.date, p.value]));
function shiftMonths(date: string, months: number): string {
  const [y = 1970, m = 1] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}-01`;
}
/** Annualized % change over `months` for a monthly level series. */
function annChange(points: Point[], months: number): Point[] {
  const map = toMap(points);
  const out: Point[] = [];
  for (const p of points) {
    const prev = map.get(shiftMonths(p.date, -months));
    if (fin(prev) && prev !== 0 && p.value > 0 && prev > 0)
      out.push({ date: p.date, value: ((p.value / prev) ** (12 / months) - 1) * 100 });
  }
  return out;
}
function yoy(points: Point[]): Point[] {
  const map = toMap(points);
  return points.flatMap((p) => {
    const prev = map.get(shiftMonths(p.date, -12));
    return fin(prev) && prev !== 0 ? [{ date: p.date, value: (p.value / prev - 1) * 100 }] : [];
  });
}
const lastOf = (points: Point[]): Point | null => points[points.length - 1] ?? null;
const pctOf = (points: Point[], value: number | null) =>
  fin(value) ? percentileRank(points.map((p) => p.value), value) : null;

// ---------------------------------------------------------------------------
// Institutional methodology catalog (published methods, source-linked)
// ---------------------------------------------------------------------------

export interface MethodologyEntry {
  institution: string; model: string; question: string; dataProcessing: string;
  variables: string; modelForm: string; validation: string; forecastEval: string;
  requiredInputs: string; have: string; missing: string; adopt: string; sourceUrl: string;
}

export const METHODOLOGIES: MethodologyEntry[] = [
  {
    institution: "Atlanta Fed", model: "GDPNow",
    question: "분기 GDP 성장률을 BEA 속보치 전에 실시간 추정",
    dataProcessing: "월별 원자료가 발표될 때마다 갱신. 미발표 월은 동적요인모형으로 채우고, 발표된 값은 그대로 사용(판단 조정 없음). GDP 13개 하위항목과 디플레이터를 BEA 연쇄가중 방식으로 합산.",
    variables: "약 125개 월별 시리즈(동적요인), 13개 GDP 하위항목, 항목별 월별 원자료",
    modelForm: "브리지 방정식(월별 원자료→분기 항목) + 단일요인 동적요인모형(Giannone–Reichlin–Small) + 분기 BVAR의 정확도 가중 평균",
    validation: "과거 실시간 빈티지로 재현해 속보치 대비 오차 평가. 가중치는 과거 정확도로 결정하고 분기 중 고정.",
    forecastEval: "발표 시점별 나우캐스트 경로와 최종 속보치의 차이(RMSE)를 공개. 수정 이력 문서로 모형 변경을 추적.",
    requiredInputs: "GDP 하위항목 월별 원자료(소매·무역·주택착공·내구재·개인소득 등), BEA 기여도, 빈티지",
    have: "BEA 기여도·PCE·소매판매·주택착공·산업생산 등 핵심 원자료와 일부 빈티지 보유",
    missing: "무역·도매재고·건설지출 등 항목별 원자료 전체와 실시간 빈티지 패널",
    adopt: "항목 분해 후 합산, 발표 시점 고정, 판단 조정 배제, 오차의 사후 공개 원칙을 연구 A·전망 관리에 적용",
    sourceUrl: "https://www.atlantafed.org/research-and-data/data/gdpnow",
  },
  {
    institution: "Cleveland Fed", model: "Inflation Nowcasting",
    question: "당월 CPI·PCE(전체·근원) 인플레이션을 공식 발표 전에 일별 추정",
    dataProcessing: "혼합 빈도 10개 시리즈만 사용: 일별 브렌트유, 주별 소매 휘발유 가격, 월별 CPI·PCE 구성요소. 근원·식품은 최근 12개월 평균, 휘발유는 유가 정보로 추정 후 가중 합산. CPI 발표 후 PCE로 변환하는 시차 조정 단계 포함.",
    variables: "CPI·근원 CPI·식품 CPI·휘발유 CPI, PCE·근원 PCE·식품 PCE, 브렌트유, 소매 휘발유 가격",
    modelForm: "구성요소 분해형 단순 모형(Knotek–Zaman). 복잡한 모형보다 단순 기준이 실시간에서 강하다는 검증 결과에 기반.",
    validation: "실시간 표본으로 Greenbook·Blue Chip·SPF와 정확도 비교(2023년 평가). 월초 나우캐스트는 월말보다 부정확함을 명시.",
    forecastEval: "발표값 확정 후 나우캐스트 오차를 누적 평가. 결측 월(정부 셧다운) 처리 방식을 별도 문서화.",
    requiredInputs: "식품·휘발유 세부 물가지수, 주별 휘발유 가격, 일별 유가",
    have: "전체·근원 CPI/PCE와 브렌트·WTI 일별 가격 보유",
    missing: "식품·휘발유 세부 CPI와 주별 소매 휘발유 가격(EIA)",
    adopt: "단순 기준 모형(12개월 평균)을 복잡 모형의 벤치마크로 강제하는 원칙을 연구 B 표본 외 평가에 적용",
    sourceUrl: "https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting",
  },
  {
    institution: "Chicago Fed", model: "NFCI / ANFCI",
    question: "금융여건의 긴축·완화 정도를 단일 지수로 주간 측정",
    dataProcessing: "105개 지표(주간·월간·분기 혼합)를 표본 평균·표준편차로 표준화. ANFCI는 각 지표에서 경기활동(CFNAI)·인플레이션·실업률 갭 등 거시 요인을 먼저 제거.",
    variables: "위험·신용·레버리지 3개 범주의 105개 금융 지표",
    modelForm: "동적요인모형의 단일 공통요인. 가중치는 지표 간 공통 변동을 가장 잘 설명하도록 추정(Brave–Butters).",
    validation: "1971년 이후 평균 0·표준편차 1로 정규화. 하위지수 분해로 어느 범주가 지수를 움직였는지 검증 가능.",
    forecastEval: "전망 모형이 아닌 동행 지수. 과거 긴축 국면과의 비교로 해석하고 인과 주장은 하지 않음.",
    requiredInputs: "신용 스프레드·은행 대출·레버리지 등 105개 원지표",
    have: "NFCI·ANFCI·하위지수 3종 자체를 FRED로 보유(재구성 불필요)",
    missing: "원지표 105개 전체와 가중치(공개 목록은 있으나 수집·유지 비용 큼)",
    adopt: "표준화 후 공통요인 추출과 범주 분해를 연구 D 주성분·연구 C 금융환경 분석에 적용",
    sourceUrl: "https://www.chicagofed.org/research/data/nfci/about",
  },
  {
    institution: "New York Fed", model: "ACM Term Premium",
    question: "국채 수익률을 기대 단기금리 경로와 기간 프리미엄으로 분해",
    dataProcessing: "GSW 무이표 수익률 곡선에서 주성분 5개 요인 추출. 월별 재추정으로 과거 프리미엄이 소폭 수정될 수 있음을 명시.",
    variables: "만기별 무이표 수익률(1961년 이후), 요인 VAR, 채권 초과수익률",
    modelForm: "무차익 아핀 기간구조 모형(Adrian–Crump–Moench 2013). 선형 회귀 3단계로 위험가격을 추정하고 적합 수익률−위험중립 수익률=기간 프리미엄.",
    validation: "표본 기간 민감도와 모형 간 차이(Kim–Wright 등)를 병행 확인. 프리미엄은 관측값이 아닌 모형 추정임을 전제.",
    forecastEval: "전망이 아닌 분해. 기대 경로의 사후 실현과 비교해 모형 가정을 점검.",
    requiredInputs: "GSW 무이표 곡선 전체 또는 NY Fed 공개 ACM 파일(1~10년, 일별·월말)",
    have: "만기별 명목·실질 수익률과 손익분기 인플레이션 보유",
    missing: "ACM 프리미엄 시리즈 자체(공개 파일 수집 필요), GSW 곡선 원자료",
    adopt: "관측 수익률과 모형 분해를 구분 표기하고 잔차 원인을 단정하지 않는 원칙 유지",
    sourceUrl: "https://libertystreeteconomics.newyorkfed.org/2014/05/treasury-term-premia-1961-present/",
  },
  {
    institution: "New York Fed", model: "Yield Curve Recession Model",
    question: "10년−3개월 금리차로 12개월 후 경기침체 확률 추정",
    dataProcessing: "월평균 금리차(3개월물은 채권등가수익률 환산)만 사용. 일별 역전은 허위 신호가 잦아 월평균을 고집.",
    variables: "10년 국채 수익률, 3개월 국채 수익률, NBER 침체 판정",
    modelForm: "단일 변수 프로빗 P=Φ(α+β·스프레드). 공개 계수는 1959~2009년 추정값(α=−0.5333, β=−0.6330).",
    validation: "표본 외 침체 선행 성능과 허위 신호를 Estrella–Trubin(2006)이 점검. 단일 지표 모형의 한계를 명시.",
    forecastEval: "매월 확률을 공개하고 12개월 후 실현과 대조 가능. 계수는 고정해 사후 조정하지 않음.",
    requiredInputs: "장기 금리차와 NBER 침체 구간",
    have: "T10Y3M 일별과 USREC 월별을 보유해 재현·재추정 모두 가능",
    missing: "없음(연구 A에서 공개 계수 재현과 자체 재추정을 병행)",
    adopt: "고정 계수 공개·월평균 사용·단일 지표 한계 명시를 연구 A에 그대로 적용",
    sourceUrl: "https://docs.pyeconomics.dev/en/main/reference/models/macro/recession_probability.html",
  },
  {
    institution: "Federal Reserve Board", model: "Financial Stability Report",
    question: "충격이 아닌 취약성(vulnerability)의 축적을 감시",
    dataProcessing: "예측 불가능한 충격과 측정 가능한 취약성을 구분. 자산평가·기업/가계 차입·금융부문 레버리지·조달 위험 4개 범주로 지표를 조직.",
    variables: "평가 배수, 부채비율·원리금 부담, 금융기관 레버리지, 단기 조달 의존도 등",
    modelForm: "단일 종합점수 대신 범주별 판단과 상호작용 서술. 정량 지표와 정성 평가를 분리.",
    validation: "과거 위기 전 취약성 지표의 거동을 대조. 범주 밖의 신규 위험은 별도 기술.",
    forecastEval: "위기 확률을 제시하지 않음. 취약성 수준의 변화 방향으로 평가.",
    requiredInputs: "부문별 부채·레버리지·조달 구조 데이터(Z.1 등)",
    have: "신용 스프레드·NFCI·은행 대출·가계 부채상환비율 등 일부 보유",
    missing: "Z.1 부문별 대차대조표, 비은행 레버리지·조달 지표",
    adopt: "종합 위험 점수를 만들지 않고 범주별 신호와 상충 신호를 병기하는 기존 원칙의 근거",
    sourceUrl: "https://www.federalreserve.gov/publications/2026-november-financial-stability-report-purpose-and-framework.htm",
  },
  {
    institution: "St. Louis Fed (McCracken–Ng)", model: "FRED-MD / FRED-QD",
    question: "거시 연구용 대형 패널의 표준 데이터셋과 변환 규칙 제공",
    dataProcessing: "월별 약 126개·분기 시리즈를 그룹별로 조직하고 시리즈별 정상성 변환 코드(tcode 1~7: 수준·차분·로그차분 등)를 부여. 월별 빈티지 파일을 보존해 실시간 재현 가능.",
    variables: "산출·노동·주택·소비/주문/재고·통화/신용·금리/환율·물가·주식 등 8개 그룹",
    modelForm: "데이터셋 자체는 모형이 아님. 요인모형·예측 경연의 공통 입력으로 설계.",
    validation: "변환 코드와 그룹 정의를 공개해 연구 간 비교 가능성 확보. 제3자 저작권 시리즈는 제외.",
    forecastEval: "빈티지 패널로 당시 정보만 사용한 표본 외 평가를 가능하게 함.",
    requiredInputs: "FRED-MD/QD 빈티지 CSV와 부록(그룹·tcode)",
    have: "FRED 86개 시리즈와 ALFRED 빈티지 일부 보유",
    missing: "FRED-MD 전체 패널과 월별 빈티지 아카이브, tcode 매핑",
    adopt: "변수 변환을 시리즈별로 선언하고 빈티지를 보존하는 원칙을 전 분석에 적용",
    sourceUrl: "https://macroforecast.readthedocs.io/en/latest/datasets/fred_md.html",
  },
  {
    institution: "Philadelphia Fed", model: "Survey of Professional Forecasters (SPF)",
    question: "전문가 전망의 분포와 정확도를 장기 추적",
    dataProcessing: "분기마다 BEA GDP 발표 직후 설문, 약 1주 내 회수. 점전망·확률전망·장기전망·침체확률을 구분 수집하고 익명 개별 응답을 공개.",
    variables: "실질 GDP·물가·고용 등 약 23개 변수, 현재 분기~4분기 후와 연간 전망",
    modelForm: "합의값은 중앙값 기준. '중앙값의 성장률'과 '성장률의 중앙값' 중 어느 합의가 정확한지 Diebold–Mariano 검정으로 검증한 연구 존재.",
    validation: "1968년 이후 실시간 기록으로 전망 오차·편향·이견(disagreement)을 평가. 실현값은 당시 빈티지 기준으로 대조해야 한다는 주의 포함.",
    forecastEval: "전망 시점·대상 기간·실현값을 고정해 사후 평가. 패널 구성 변화(생존 편향)를 기록.",
    requiredInputs: "SPF 개별 응답·합의 파일과 실현값 빈티지",
    have: "실현값(공식 지표와 빈티지 일부) 보유",
    missing: "SPF 전망 데이터 자체(공개 파일 수집 필요)",
    adopt: "전망 생성 시각·빈티지·대상 기간을 고정하고 오차를 사후 평가하는 전망 관리 구조의 원형",
    sourceUrl: "https://www.philadelphiafed.org/-/media/frbp/assets/economy/articles/economic-insights/2019/q4/eiq419-spf-50.pdf",
  },
  {
    institution: "BlackRock Investment Institute", model: "Capital Market Assumptions",
    question: "자산별 장기 기대수익·위험·상관을 시나리오로 제시",
    dataProcessing: "거시 가정(성장·인플레이션·금리)을 자산 수익 동인과 연결. 단일 기준 시나리오가 아닌 복수 시나리오와 확신 구간을 분기마다 갱신.",
    variables: "자산별 현금흐름·밸류에이션·금리·메가포스(AI·지정학) 가정",
    modelForm: "구성요소 분해(building blocks): 인플레이션+실질성장+밸류에이션 변화+수익률 등. 주식은 증강 DCF로 기대수익 산출.",
    validation: "가정 간 정합성(금리 가정이 채권·주식·사모에 동시 반영)을 점검. 점추정 자체의 불확실성을 구간으로 표현.",
    forecastEval: "장기(5~10년) 가정이므로 단기 실현으로 평가하지 않음. 시나리오별 추적 기록 유지.",
    requiredInputs: "자산별 현금흐름·밸류에이션·상관 구조와 거시 시나리오",
    have: "24개 자산 가격 이력과 상관 구조, 기업 현금흐름 보유",
    missing: "배당·총수익률, 사모자산, 자산별 현금흐름 전망",
    adopt: "점전망 대신 시나리오·구간과 가정 정합성을 요구하는 원칙. 임의 종합점수 금지와 연결",
    sourceUrl: "https://www.blackrock.com/institutions/en-zz/insights/charts/capital-market-assumptions",
  },
  {
    institution: "Kenneth French Data Library", model: "Fama–French 요인·산업 포트폴리오",
    question: "체계적 위험 요인의 수익률을 재현 가능하게 제공",
    dataProcessing: "매년 6월 말 포트폴리오 재구성으로 회계 데이터의 공시 시차를 반영(미래 정보 차단). NYSE 기준점(breakpoint)으로 소형주 왜곡 방지, 가치 가중 수익률 사용.",
    variables: "시장·규모(SMB)·가치(HML)·수익성(RMW)·투자(CMA)·모멘텀 요인, 산업 포트폴리오",
    modelForm: "2×3 독립 정렬로 6개 포트폴리오를 만들고 요인 수익률을 포트폴리오 수익률 차이로 정의.",
    validation: "구성 규칙 전체 공개로 재현 가능. 배당 포함 총수익률 기준임을 명시.",
    forecastEval: "요인 노출 회귀의 절편(알파)과 설명력으로 모형 적합도를 평가. 표본 외 기간 검증이 표준.",
    requiredInputs: "전 상장기업 수익률·시가총액·회계 데이터(CRSP/Compustat) 또는 공개 요인 파일",
    have: "24개 자산 가격수익률(배당 제외)과 상위 500종목 재무(수집 진행 중, 커버리지 화면에서 기업 수 확인)",
    missing: "요인 수익률 파일, 전체 시장·상장폐지 포함 수익률, 배당 조정 가격",
    adopt: "공시 시차 반영, 기준점 공개, 총수익률/가격수익률 구분을 연구 D·E에 적용",
    sourceUrl: "https://mba.tuck.dartmouth.edu/pages/faculty/Ken.french/Data_Library/f-f_5_factors_2x3.html",
  },
  {
    institution: "Damodaran (NYU Stern)", model: "Implied ERP · 산업별 가치평가 데이터",
    question: "시장 가격이 내포한 주식위험프리미엄과 산업 기준값 제공",
    dataProcessing: "S&P 500 배당+자사주 매입 현금흐름을 5년 성장 후 장기 성장으로 투영하고 지수 수준과 일치하는 할인율에서 국채 수익률을 차감. 산업 데이터는 매년 1월 갱신, 파일이 덮어써지므로 빈티지 보존 필요.",
    variables: "지수 수준, 배당·바이백, 이익 성장 전망, 10년 국채 수익률, 산업별 베타·마진·배수",
    modelForm: "내포 프리미엄(implied ERP): 과거 평균이 아닌 현재 가격에서 역산. 역사 프리미엄과의 차이를 명시.",
    validation: "내포 프리미엄의 이후 수익률 예측력을 역사 프리미엄과 비교한 검증 제시.",
    forecastEval: "월별 내포 ERP 기록을 축적해 사후 수익률과 대조.",
    requiredInputs: "지수 배당·바이백 총액, 이익 전망, 산업 분류 재무 집계",
    have: "상위 500종목 현금흐름·주식보상·주가(수집 진행 중)와 국채 수익률 보유",
    missing: "지수 전체 배당·바이백, 애널리스트 이익 전망, 산업 집계",
    adopt: "가격에서 역산한 기대와 실현 성장의 괴리를 분리하는 관점을 연구 E에 적용",
    sourceUrl: "https://pages.stern.nyu.edu/~adamodar/podcasts/valspr23/session6slides.pdf",
  },
  {
    institution: "OFR (재무부 산하)", model: "Financial Stress Index (FSI)",
    question: "글로벌 금융 스트레스를 일별 단일 지수와 기여도 분해로 측정",
    dataProcessing: "33개 시장 변수를 역사 평균·표준편차로 표준화하고 스트레스 방향으로 부호 조정. 가중치는 최근 500거래일 롤링 주성분으로 동적 추정. 당일 값은 이후 수정되지 않음.",
    variables: "신용·주식평가·조달·안전자산·변동성 5개 범주, 미국/선진/신흥 3개 지역",
    modelForm: "동적 주성분(단일 잠재요인) 가중 평균. 범주·지역별 기여도 분해 제공.",
    validation: "변수 선별 단계에서 중복 지표를 제거. 과거 위기 구간에서 지수 거동을 대조.",
    forecastEval: "동행 스트레스 측정이며 위기 확률이 아님. 기여도 분해로 원인 범주를 확인.",
    requiredInputs: "글로벌 스프레드·평가·조달 변수 33개 또는 OFR 공개 지수 파일",
    have: "VIX·신용 스프레드·달러·금리 등 미국 중심 변수 보유",
    missing: "OFR FSI 시리즈 자체와 글로벌 조달 변수",
    adopt: "롤링 가중치와 기여도 분해, '확정 후 수정 없음' 원칙을 연구 D 상관 구조 분석에 적용",
    sourceUrl: "https://www.financialresearch.gov/financial-stress-index/",
  },
];

// ---------------------------------------------------------------------------
// Research dataset expansion catalog
// ---------------------------------------------------------------------------

export interface DatasetEntry {
  name: string; access: string; range: string; terms: string; cost: string;
  size: string; overlap: string; newInfo: string; priority: string; status: string; sourceUrl: string;
}

export const DATASETS: DatasetEntry[] = [
  {
    name: "FRED-MD / FRED-QD 빈티지", access: "St. Louis Fed 공개 CSV(현재·과거 빈티지 아카이브)",
    range: "1959년 이후 월별 약 126개 시리즈", terms: "연구용 무료, 제3자 저작권 시리즈 제외",
    cost: "무료", size: "빈티지당 수 MB, 전체 아카이브 수백 MB 수준",
    overlap: "보유 FRED 86개와 상당 부분 중복", newInfo: "변환 코드·그룹 정의와 월별 빈티지 패널(실시간 재현)",
    priority: "높음 — 빈티지 패널이 표본 외 평가의 전제", status: "미수집(승인 시 수집 가능)",
    sourceUrl: "https://macroforecast.readthedocs.io/en/latest/datasets/fred_md.html",
  },
  {
    name: "SPF (전문가 전망)", access: "Philadelphia Fed 공개 파일(합의·개별 응답)",
    range: "1968년 이후 분기", terms: "무료 공개", cost: "무료", size: "수 MB",
    overlap: "실현값은 보유 지표와 중복", newInfo: "전망 분포·이견·합의 오차 평가 기준",
    priority: "높음 — 전망 평가 벤치마크", status: "미수집",
    sourceUrl: "https://www.philadelphiafed.org/-/media/frbp/assets/economy/articles/economic-insights/2019/q4/eiq419-spf-50.pdf",
  },
  {
    name: "ACM Term Premium", access: "NY Fed 공개 Excel(일별·월말, 1~10년)",
    range: "1961년 이후", terms: "NY Fed 이용약관, 출처 표기", cost: "무료", size: "수 MB",
    overlap: "명목 수익률은 보유", newInfo: "기대 단기금리 경로와 기간 프리미엄 분해",
    priority: "높음 — 금리 분해의 핵심 결측", status: "미수집",
    sourceUrl: "https://libertystreeteconomics.newyorkfed.org/2014/05/treasury-term-premia-1961-present/",
  },
  {
    name: "GDPNow 변경 이력", access: "Atlanta Fed 공개 스프레드시트(원자료·모형 중간값·요인 포함)",
    range: "분기별 나우캐스트 경로", terms: "개인·교육용 재생산 허용 표기", cost: "무료", size: "분기당 수 MB",
    overlap: "GDP 기여도는 보유", newInfo: "발표 시점별 나우캐스트 경로와 오차 평가",
    priority: "중간", status: "미수집",
    sourceUrl: "https://www.atlantafed.org/research-and-data/data/gdpnow",
  },
  {
    name: "Cleveland Inflation Nowcasting", access: "Cleveland Fed 공개 일별 나우캐스트",
    range: "2013년 이후 일별", terms: "무료 공개", cost: "무료", size: "소규모",
    overlap: "CPI/PCE 실현값은 보유", newInfo: "당월 물가 나우캐스트와 단순 기준 모형 오차",
    priority: "중간", status: "미수집",
    sourceUrl: "https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting",
  },
  {
    name: "Financial Accounts Z.1", access: "연준 공개 CSV/XML, FRED 경유 가능(DDP는 2027년 종료 예정)",
    range: "1945년 이후 분기, 부문별 대차대조표", terms: "무료 공개", cost: "무료",
    size: "전체 XML 약 592MB, 선별 시리즈는 소규모",
    overlap: "가계 부채 일부는 보유", newInfo: "부문별 레버리지·조달 구조(취약성 분석)",
    priority: "높음 — 금융안정 범주 분석의 전제", status: "미수집(선별 시리즈만 권장)",
    sourceUrl: "https://www.federalreserve.gov/Releases/z1/DEFAULT.HTM",
  },
  {
    name: "SLOOS (은행 대출 기준)", access: "연준 공개, FRED 시리즈로도 제공",
    range: "1990년 이후 분기(항목별 상이)", terms: "무료 공개", cost: "무료", size: "소규모",
    overlap: "은행 대출 잔액은 보유", newInfo: "대출 기준 강화/완화 순비율(신용 공급 신호)",
    priority: "높음 — 연구 C의 핵심 결측 변수", status: "미수집(FRED 카탈로그 추가 가능)",
    sourceUrl: "https://www.federalreserve.gov/data/sloos.htm",
  },
  {
    name: "CFTC COT (선물 포지션)", access: "CFTC 공개 연도별 압축 파일·Public Reporting API",
    range: "Legacy 1986년, TFF/Disaggregated 2006년 이후 주간", terms: "공공 도메인, 출처 표기 요청",
    cost: "무료", size: "연도별 수 MB, 선별 계약만이면 소규모",
    overlap: "없음", newInfo: "금리·주식·원자재 선물 포지셔닝(수급 신호)",
    priority: "중간", status: "미수집",
    sourceUrl: "https://www.cftc.gov/MarketReports/CommitmentsofTraders/HistoricalCompressed/index.htm",
  },
  {
    name: "Kenneth French 요인·산업 포트폴리오", access: "Dartmouth 공개 파일(CSV)",
    range: "1926/1963년 이후 일별·월별", terms: "연구용 무료 공개", cost: "무료", size: "수 MB",
    overlap: "없음(배당 포함 총수익률 기준)", newInfo: "시장·규모·가치·수익성·투자·모멘텀 요인과 산업 수익률",
    priority: "높음 — 요인 노출 분석의 전제", status: "미수집",
    sourceUrl: "https://mba.tuck.dartmouth.edu/pages/faculty/Ken.french/Data_Library/f-f_5_factors_2x3.html",
  },
  {
    name: "OFR Financial Stress Index", access: "OFR 공개 지수·기여도 파일",
    range: "2000년 이후 일별(변수별 상이)", terms: "무료 공개", cost: "무료", size: "소규모",
    overlap: "NFCI·STLFSI와 개념 중복, 글로벌 범위가 다름", newInfo: "글로벌 스트레스와 범주·지역 기여도",
    priority: "중간", status: "미수집",
    sourceUrl: "https://www.financialresearch.gov/financial-stress-index/",
  },
];

export const DATA_GAPS: { name: string; reason: string; workaround: string }[] = [
  { name: "일중(intraday) 금융 데이터", reason: "공개 무료 범위가 제한적이고 재배포 조건이 엄격함", workaround: "일봉 종가 기준 분석으로 한정하고 발표일 이벤트 스터디는 일 단위로 수행" },
  { name: "발표 직전 컨센서스", reason: "서베이 컨센서스는 유료 벤더 데이터", workaround: "SPF 분기 전망과 자체 단순 기준 모형으로 대체, 서프라이즈 분석은 보류" },
  { name: "금리선물 내포 정책 경로", reason: "선물 가격 이력은 유료 또는 제한적 공개", workaround: "국채 수익률·손익분기 인플레이션으로 대체하고 정책 기대와 프리미엄을 분리하지 않음" },
  { name: "옵션 내포 변동성·스큐", reason: "옵션 체인 이력은 유료", workaround: "VIX 수준과 실현 변동성만 사용" },
  { name: "전체 시장·상장폐지 포함 수익률", reason: "CRSP 등 유료, 생존자 편향 제거 불가", workaround: "24개 자산 표본 한계를 명시하고 요인 분석은 French 공개 파일 도입 후 수행" },
  { name: "배당 조정 가격·총수익률", reason: "현재 일봉 제공처가 배당 조정을 제공하지 않음", workaround: "모든 수익률을 가격수익률로 라벨링, 총수익률 주장 금지" },
];

// ---------------------------------------------------------------------------
// Study payload shape
// ---------------------------------------------------------------------------

const tableSchema = z.object({
  title: z.string(), columns: z.array(z.string()),
  rows: z.array(z.array(z.string())), note: z.string(),
});
const chartSchema = z.object({
  title: z.string(), unit: z.string(), note: z.string(),
  series: z.array(z.object({ key: z.string(), label: z.string() })),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
});
const studySchema = z.object({
  id: z.string(), code: z.string(), title: z.string(), question: z.string(),
  priorResearch: z.array(z.object({ label: z.string(), url: z.string() })),
  method: z.string(), sample: z.string(), verdict: z.string(),
  findings: z.array(z.string()), tables: z.array(tableSchema), charts: z.array(chartSchema),
  diagnostics: z.array(z.object({ check: z.string(), result: z.string(), detail: z.string() })),
  limitations: z.array(z.string()), missingInputs: z.array(z.string()),
});
type Study = z.infer<typeof studySchema>;
type Chart = z.infer<typeof chartSchema>;

function chartFromSeries(
  title: string, unit: string, note: string,
  series: { key: string; label: string; points: Point[] }[], maxRows = 240,
): Chart {
  const dates = [...new Set(series.flatMap((s) => s.points.map((p) => p.date)))].sort();
  const step = Math.max(1, Math.ceil(dates.length / maxRows));
  const picked = dates.filter((_, i) => i % step === 0 || i === dates.length - 1);
  const maps = series.map((s) => toMap(s.points));
  return {
    title, unit, note,
    series: series.map(({ key, label }) => ({ key, label })),
    rows: picked.map((date) => {
      const row: Record<string, string | number | null> = { period: date };
      series.forEach((s, i) => { row[s.key] = r2(maps[i]?.get(date) ?? null, 3); });
      return row;
    }),
  };
}

const recessionMonths = (usrec: Point[]) =>
  new Set(usrec.filter((p) => p.value >= 0.5).map((p) => monthKey(p.date)));

// --- Study A: business cycle ----------------------------------------------

async function studyA(ctx: Ctx): Promise<Study> {
  const pks = ["fred:PAYEMS", "fred:INDPRO", "fred:PCEC96", "fred:RSAFS", "fred:UNRATE",
    "fred:ICSA", "fred:CFNAI", "fred:GDPC1", "fred:USREC", "fred:T10Y3M", "fred:PERMIT", "fred:TCU"];
  const data = await loadSeries(ctx, pks);
  const get = (pk: string) => data.get(pk) ?? [];
  const rec = recessionMonths(get("fred:USREC"));

  const payems = monthlyLast(get("fred:PAYEMS"));
  const payMap = toMap(payems);
  const payChange3m: Point[] = payems.flatMap((p) => {
    const prev = payMap.get(shiftMonths(p.date, -3));
    return fin(prev) ? [{ date: p.date, value: (p.value - prev) / 3 }] : [];
  });
  const indpro3 = annChange(monthlyLast(get("fred:INDPRO")), 3);
  const pce3 = annChange(monthlyLast(get("fred:PCEC96")), 3);
  const retail3 = annChange(monthlyLast(get("fred:RSAFS")), 3);
  const unrate = monthlyLast(get("fred:UNRATE"));
  const unMap = toMap(unrate);
  const sahm: Point[] = unrate.flatMap((p) => {
    const avg3 = (d: string) => {
      const vals = [0, -1, -2].map((s) => unMap.get(shiftMonths(d, s)));
      return vals.every(fin) ? mean(vals as number[]) : null;
    };
    const cur = avg3(p.date);
    // Official Sahm gap excludes the current month from the minimum.
    const past = Array.from({ length: 12 }, (_, i) => avg3(shiftMonths(p.date, -(i + 1)))).filter(fin) as number[];
    return fin(cur) && past.length >= 12 ? [{ date: p.date, value: cur - Math.min(...past) }] : [];
  });
  const icsa = monthlyAvg(get("fred:ICSA"));
  const cfnai = monthlyLast(get("fred:CFNAI"));
  const cfnaiMap = toMap(cfnai);
  const cfnai3: Point[] = cfnai.flatMap((p) => {
    const vals = [0, -1, -2].map((s) => cfnaiMap.get(shiftMonths(p.date, s)));
    return vals.every(fin) ? [{ date: p.date, value: mean(vals as number[]) as number }] : [];
  });
  const gdp = get("fred:GDPC1");
  const gdpGrowth: Point[] = gdp.flatMap((p, i) => {
    const prev = gdp[i - 1];
    // Only consecutive quarters: a missing quarter must not be treated
    // as a one-quarter change.
    return prev && prev.value > 0 && shiftMonths(p.date, -3) === prev.date
      ? [{ date: p.date, value: ((p.value / prev.value) ** 4 - 1) * 100 }] : [];
  });
  const permitYoy = yoy(monthlyLast(get("fred:PERMIT")));

  const indicators: { label: string; unit: string; points: Point[]; sign: 1 | -1; digits: number }[] = [
    { label: "비농업 고용 3개월 평균 증감", unit: "천 명/월", points: payChange3m, sign: 1, digits: 0 },
    { label: "산업생산 3개월 연율", unit: "%", points: indpro3, sign: 1, digits: 1 },
    { label: "실질 PCE 3개월 연율", unit: "%", points: pce3, sign: 1, digits: 1 },
    { label: "소매판매(명목) 3개월 연율", unit: "%", points: retail3, sign: 1, digits: 1 },
    { label: "실업률 3개월 평균 상승폭(Sahm 갭)", unit: "%p", points: sahm, sign: -1, digits: 2 },
    { label: "신규 실업수당 청구 월평균", unit: "건", points: icsa, sign: -1, digits: 0 },
    { label: "CFNAI 3개월 평균", unit: "지수", points: cfnai3, sign: 1, digits: 2 },
    { label: "주택 건축허가 전년동월비", unit: "%", points: permitYoy, sign: 1, digits: 1 },
  ];
  const rows = indicators.map((ind) => {
    const last = lastOf(ind.points);
    const recVals = ind.points.filter((p) => rec.has(monthKey(p.date))).map((p) => p.value);
    const expVals = ind.points.filter((p) => !rec.has(monthKey(p.date))).map((p) => p.value);
    return [
      ind.label, last ? `${fmt(last.value, ind.digits)} ${ind.unit}` : "—", last?.date.slice(0, 7) ?? "—",
      fin(pctOf(ind.points, last?.value ?? null)) ? `${fmt(pctOf(ind.points, last?.value ?? null), 0)}백분위` : "—",
      fmt(mean(recVals), ind.digits), fmt(mean(expVals), ind.digits),
      `${ind.points[0]?.date.slice(0, 7) ?? "—"}~ (n=${ind.points.length})`,
    ];
  });

  // Equal-weight z-score composite (sign-aligned). Primary series uses
  // expanding-window standardization: each month's z uses only
  // observations strictly before it (minimum 60), so historical values
  // contain no future information. The full-sample version is kept only
  // as a comparison — it rearranges the past with future data and must
  // not be read as a real-time signal.
  const zExpanding = indicators.map((ind) => {
    const out = new Map<string, number>();
    const vals: number[] = [];
    for (const p of ind.points) {
      if (vals.length >= 60) {
        const m = mean(vals) ?? 0, sd = stdev(vals) ?? 1;
        out.set(monthKey(p.date), ind.sign * (p.value - m) / (sd || 1));
      }
      vals.push(p.value);
    }
    return out;
  });
  const zFullSample = indicators.map((ind) => {
    const vals = ind.points.map((p) => p.value);
    const m = mean(vals) ?? 0, sd = stdev(vals) ?? 1;
    return new Map(ind.points.map((p) => [monthKey(p.date), ind.sign * (p.value - m) / (sd || 1)]));
  });
  // A month enters the composite when at least 5 of 8 indicators are
  // published; requiring all 8 would freeze the index at the slowest
  // release. The available count is reported with the latest value.
  const buildComposite = (zMaps: Map<string, number>[]) => {
    const months = [...new Set(zMaps.flatMap((m) => [...m.keys()]))].sort();
    const out: Point[] = [];
    let count = 0;
    for (const mk of months) {
      const vals = zMaps.map((m) => m.get(mk)).filter(fin) as number[];
      if (vals.length >= 5) {
        out.push({ date: `${mk}-01`, value: mean(vals) as number });
        count = vals.length;
      }
    }
    return { points: out, count };
  };
  const compositeBuilt = buildComposite(zExpanding);
  const composite = compositeBuilt.points;
  const compositeCount = compositeBuilt.count;
  const compositeFullLast = lastOf(buildComposite(zFullSample).points);
  const compLast = lastOf(composite);
  const compRec = mean(composite.filter((p) => rec.has(monthKey(p.date))).map((p) => p.value));
  const compExp = mean(composite.filter((p) => !rec.has(monthKey(p.date))).map((p) => p.value));

  // Yield-curve probit: published NY Fed coefficients vs own re-estimation.
  const spreadM = monthlyAvg(get("fred:T10Y3M"));
  const usrecMap = new Map(get("fred:USREC").map((p) => [monthKey(p.date), p.value]));
  const probitX: number[] = [], probitY: number[] = [], probitDates: string[] = [];
  for (const p of spreadM) {
    const mk = monthKey(p.date);
    const future = monthKey(shiftMonths(p.date, 12));
    const yv = usrecMap.get(future);
    if (fin(yv) && mk >= "1976-01") { probitX.push(p.value); probitY.push(yv >= 0.5 ? 1 : 0); probitDates.push(mk); }
  }
  const own = probit(probitY, probitX);
  const spreadLast = lastOf(spreadM);
  const nyProb = spreadLast ? normCdf(-0.5333 - 0.6330 * spreadLast.value) * 100 : null;
  const ownProb = own && spreadLast ? normCdf(own.alpha + own.beta * spreadLast.value) * 100 : null;
  // Purged pseudo out-of-sample: training outcomes (predictor + 12m)
  // must be realized by 2009-12, so training predictors end 2008-12 and
  // evaluation starts 2010-01. Estimating "through 2009" on predictors
  // whose outcomes land in 2010 would leak the evaluation period.
  const trainIdx = probitDates.map((d, i) => (d <= "2008-12" ? i : -1)).filter((i) => i >= 0);
  const testIdx = probitDates.map((d, i) => (d >= "2010-01" ? i : -1)).filter((i) => i >= 0);
  const train = trainIdx.length > 60
    ? probit(trainIdx.map((i) => probitY[i] as number), trainIdx.map((i) => probitX[i] as number))
    : null;
  let oosBrier: number | null = null, oosBase: number | null = null;
  if (train && testIdx.length > 0) {
    oosBrier = mean(testIdx.map((i) =>
      (normCdf(train.alpha + train.beta * (probitX[i] as number)) - (probitY[i] as number)) ** 2));
    const baseRate = mean(trainIdx.map((i) => probitY[i] as number)) ?? 0;
    oosBase = mean(testIdx.map((i) => (baseRate - (probitY[i] as number)) ** 2));
  }

  const gdpLast = lastOf(gdpGrowth);
  const verdict = compLast
    ? `모멘텀 합성지수(확장창 표준화) ${fmtS(compLast.value)}σ (${compLast.date.slice(0, 7)}, 가용 지표 ${compositeCount}/8개), 침체기 평균 ${fmt(compRec)}σ·확장기 평균 ${fmt(compExp)}σ와 비교. 전체 표본 표준화 값은 ${fmtS(compositeFullLast?.value ?? null)}σ로, 과거 값에 미래 정보가 들어가므로 실시간 신호로 쓰지 않는다. 수익률곡선 침체확률(NY Fed 계수) ${fmt(nyProb, 1)}%.`
    : "데이터 부족으로 결론 보류";
  return {
    id: "A", code: "연구 A", title: "미국 경기순환과 경제 모멘텀",
    question: "현재 경제 활동의 방향과 속도는 과거 침체·확장 국면과 비교해 어디에 있는가?",
    priorResearch: [
      { label: "Atlanta Fed GDPNow (브리지 방정식·동적요인)", url: "https://www.atlantafed.org/research-and-data/data/gdpnow" },
      { label: "NY Fed 수익률곡선 침체 모형", url: "https://docs.pyeconomics.dev/en/main/reference/models/macro/recession_probability.html" },
      { label: "Chicago Fed CFNAI/NFCI 공통요인 접근", url: "https://www.chicagofed.org/research/data/nfci/about" },
    ],
    method: "지표별 변환(3개월 연율·3개월 평균 증감·Sahm 갭)을 선언한 뒤 부호 정렬 확장창 z-score(과거 관측만으로 표준화, 최소 60개월) 동일가중 합성. 수익률곡선은 NY Fed 공개 계수 재현과 자체 프로빗 재추정(AUC·Brier·표본 외 평가)을 병행. 결측은 보간하지 않고 가용 지표 5개 이상인 달만 합성(개수 명시).",
    sample: `합성지수 공통 표본 ${composite[0]?.date.slice(0, 7) ?? "—"}~${compLast?.date.slice(0, 7) ?? "—"} (n=${composite.length}개월), 프로빗 n=${own?.n ?? 0}개월`,
    verdict,
    findings: [
      `실질 GDP 최신 분기 성장률 ${fmtS(gdpLast?.value ?? null, 1)}% (연율, ${gdpLast?.date.slice(0, 7) ?? "—"} 분기 시작 기준).`,
      `합성 모멘텀은 전체 표본 ${fmt(pctOf(composite, compLast?.value ?? null), 0)}백분위. 침체기 평균과의 거리로 국면을 읽되 단일 지수로 침체를 단정하지 않는다.`,
      own ? `자체 프로빗 α=${fmt(own.alpha, 3)}, β=${fmt(own.beta, 3)} (NY Fed 공개 α=−0.533, β=−0.633), AUC ${fmt(own.auc, 3)}, Brier ${fmt(own.brier, 4)} vs 기저율 ${fmt(own.baseBrier, 4)}.` : "프로빗 추정 불가(표본 부족).",
      train ? `학습 결과 실현 시점이 평가 구간과 겹치지 않도록 2009년을 비운(purged) 표본 외 Brier ${fmt(oosBrier, 4)} vs 기저율 기준 ${fmt(oosBase, 4)}.` : "표본 외 평가 불가.",
    ],
    tables: [
      { title: "모멘텀 지표와 국면별 평균", columns: ["지표", "최신값", "기준월", "역사 백분위", "침체기 평균", "확장기 평균", "표본"],
        rows, note: "침체·확장 구분은 NBER 판정(USREC). 백분위는 변환된 시리즈 전체 표본 기준이며 최신 수정치 기준이다(당시 공개값 아님)." },
      { title: "수익률곡선 침체확률 (12개월 후)", columns: ["모형", "계수", "최신 스프레드", "침체확률", "평가"],
        rows: [
          ["NY Fed 공개 계수", "α=−0.5333, β=−0.6330 (1959~2009 추정)", spreadLast ? `${fmtS(spreadLast.value)}%p (${spreadLast.date.slice(0, 7)} 월평균)` : "—", `${fmt(nyProb, 1)}%`, "고정 계수 재현"],
          ["자체 재추정", own ? `α=${fmt(own.alpha, 3)}, β=${fmt(own.beta, 3)}` : "—", spreadLast ? `${fmtS(spreadLast.value)}%p` : "—", `${fmt(ownProb, 1)}%`, own ? `AUC ${fmt(own.auc, 3)}, Brier ${fmt(own.brier, 4)}` : "—"],
          ["표본 외 (2010년 이후, purge 적용)", train ? `α=${fmt(train.alpha, 3)}, β=${fmt(train.beta, 3)} (예측월 ~2008-12 추정)` : "—", "—", "—", `Brier ${fmt(oosBrier, 4)} vs 기저율 ${fmt(oosBase, 4)}`],
        ],
        note: "스프레드는 10년−3개월 월평균. 자체 추정은 보유 T10Y3M·USREC의 공통 표본(1976년 이후)이며 NY Fed 원자료(채권등가 환산)와 소폭 다를 수 있다." },
    ],
    charts: [
      chartFromSeries("모멘텀 합성지수 (확장창 z-score 동일가중)", "σ", "8개 지표 부호 정렬, 과거 관측만으로 표준화한 평균. 음수는 당시까지의 역사 평균 이하의 모멘텀.", [
        { key: "composite", label: "합성 모멘텀", points: composite },
      ]),
      chartFromSeries("실질 GDP 성장률과 고용 증감", "% / 천 명", "분기 GDP 연율 성장률과 비농업 고용 3개월 평균 월 증감(우측 단위 혼합 표기 주의).", [
        { key: "gdp", label: "실질 GDP 성장률(연율 %)", points: gdpGrowth },
        { key: "pay", label: "고용 증감(천 명/월)", points: payChange3m },
      ]),
    ],
    diagnostics: [
      { check: "미래 정보 편향", result: "표준화 통제", detail: "합성지수는 확장창 표준화로 과거 값에 미래 관측이 들어가지 않는다. 다만 지표 자체의 수정(revision)은 남아 있어 당시 공개값과 다를 수 있고, 빈티지 보유 시리즈는 제한적이다." },
      { check: "단순 기준 비교", result: "수행", detail: "침체확률은 기저율 Brier와, 모멘텀은 침체기/확장기 평균과 비교." },
      { check: "구조 변화", result: "점검", detail: "프로빗 계수를 2009년 이전/전체로 나눠 비교. 계수 이동이 크면 단일 모형 해석을 제한." },
      { check: "상관·인과", result: "구분", detail: "합성지수와 침체확률은 동행·선행 신호이며 침체의 원인 주장이 아님." },
    ],
    limitations: ["월별 지표의 발표 시차로 최신월이 지표마다 다름", "합성지수 가중치는 동일가중으로 임의적이며 요인모형 추정 가중치가 아님"],
    missingInputs: ["GDP 하위항목 월별 원자료 전체(무역·재고·건설)", "FRED-MD 빈티지 패널"],
  };
}

// --- Study B: inflation persistence ----------------------------------------

async function studyB(ctx: Ctx): Promise<Study> {
  const pks = ["fred:PCEPILFE", "fred:PCEPI", "fred:CPILFESL", "fred:CPIAUCSL", "fred:DCOILBRENTEU"];
  const data = await loadSeries(ctx, pks);
  const get = (pk: string) => monthlyLast(data.get(pk) ?? []);
  const series: { label: string; points: Point[] }[] = [
    { label: "근원 PCE", points: get("fred:PCEPILFE") },
    { label: "전체 PCE", points: get("fred:PCEPI") },
    { label: "근원 CPI", points: get("fred:CPILFESL") },
    { label: "전체 CPI", points: get("fred:CPIAUCSL") },
  ];
  const rows = series.map((s) => {
    const y = yoy(s.points), a3 = annChange(s.points, 3), a6 = annChange(s.points, 6);
    const yl = lastOf(y);
    return [s.label, yl ? `${fmt(yl.value, 2)}% (${yl.date.slice(0, 7)})` : "—",
      `${fmt(lastOf(a3)?.value ?? null, 2)}%`, `${fmt(lastOf(a6)?.value ?? null, 2)}%`,
      `${fmt(pctOf(y, yl?.value ?? null), 0)}백분위`, `n=${y.length}`];
  });

  // AR(1) on core PCE monthly inflation (annualized m/m).
  const core = get("fred:PCEPILFE");
  const coreMap = toMap(core);
  const mm: Point[] = core.flatMap((p) => {
    const prev = coreMap.get(shiftMonths(p.date, -1));
    return fin(prev) && prev > 0 ? [{ date: p.date, value: ((p.value / prev) ** 12 - 1) * 100 }] : [];
  });
  const arY = mm.slice(1).map((p) => p.value);
  const arX = mm.slice(0, -1).map((p) => [p.value]);
  const ar = ols(arY, arX);
  const rho = ar?.slopes[0] ?? null;
  const halfLife = fin(rho) && rho > 0 && rho < 1 ? Math.log(0.5) / Math.log(rho) : null;

  // Pseudo out-of-sample 12m-ahead yoy: AR iterate vs random walk vs 12m-avg (Cleveland-style).
  const coreYoy = yoy(core);
  const yoyMap = toMap(coreYoy);
  const mmMap = toMap(mm);
  const errors: Record<string, number[]> = { ar: [], rw: [], avg: [] };
  for (const p of core) {
    if (p.date < "2000-01-01") continue;
    const target = yoyMap.get(shiftMonths(p.date, 12));
    const curYoy = yoyMap.get(p.date);
    if (!fin(target) || !fin(curYoy)) continue;
    const hist = mm.filter((q) => q.date <= p.date).slice(-240);
    if (hist.length < 120) continue;
    const fit = ols(hist.slice(1).map((q) => q.value), hist.slice(0, -1).map((q) => [q.value]));
    if (!fit) continue;
    let level = p.value, lastMm = mmMap.get(p.date) ?? 0;
    for (let h = 0; h < 12; h += 1) {
      lastMm = fit.intercept + (fit.slopes[0] ?? 0) * lastMm;
      level *= (1 + lastMm / 100) ** (1 / 12);
    }
    const arForecast = (level / p.value - 1) * 100;
    const avgMm = mean(hist.slice(-12).map((q) => q.value)) ?? 0;
    const avgForecast = ((1 + avgMm / 100) ** (12 / 12) - 1) * 100;
    errors.ar?.push(arForecast - target);
    errors.rw?.push(curYoy - target);
    errors.avg?.push(avgForecast - target);
  }
  const rmse = (es: number[]) => (es.length ? Math.sqrt(mean(es.map((e) => e * e)) as number) : null);
  const mae = (es: number[]) => (es.length ? mean(es.map((e) => Math.abs(e))) : null);
  const bias = (es: number[]) => (es.length ? mean(es) : null);

  const brent = monthlyAvg(data.get("fred:DCOILBRENTEU") ?? []);
  const brentYoy = yoy(brent);
  const gapMap = new Map<string, number>();
  const headlineYoy = yoy(get("fred:PCEPI"));
  const coreYoyMap2 = toMap(coreYoy);
  for (const p of headlineYoy) {
    const c = coreYoyMap2.get(p.date);
    if (fin(c)) gapMap.set(p.date, p.value - c);
  }
  const common = brentYoy.filter((p) => gapMap.has(p.date));
  const energyCorr = corr(common.map((p) => p.value), common.map((p) => gapMap.get(p.date) as number));

  const coreLast = lastOf(coreYoy);
  return {
    id: "B", code: "연구 B", title: "인플레이션의 지속성",
    question: "근원 인플레이션은 얼마나 지속적이며, 단순 기준 모형보다 나은 예측이 가능한가?",
    priorResearch: [
      { label: "Cleveland Fed Inflation Nowcasting (단순 기준의 강건성)", url: "https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting" },
      { label: "SPF 전망 평가 방법론", url: "https://www.philadelphiafed.org/-/media/frbp/assets/economy/articles/economic-insights/2019/q4/eiq419-spf-50.pdf" },
    ],
    method: "전체·근원 CPI/PCE의 전년동월비와 3·6개월 연율을 병기. 근원 PCE 월간 상승률(연율)에 AR(1)을 추정하고 반감기를 계산. 2000년 이후 이동 240개월 추정 창으로 12개월 후 전년동월비를 AR 반복예측·랜덤워크·최근 12개월 평균(Cleveland식) 세 모형으로 표본 외 평가(최신 수정치 기준임을 명시).",
    sample: `근원 PCE 월간 n=${mm.length}, 표본 외 평가 n=${errors.ar?.length ?? 0}개 시점(중첩 구간, 이동 240개월 추정 창)`,
    verdict: `근원 PCE 전년동월비 ${fmt(coreLast?.value ?? null, 2)}% (${coreLast?.date.slice(0, 7) ?? "—"}), AR(1) ρ=${fmt(rho, 3)}, 반감기 약 ${fmt(halfLife, 1)}개월. 표본 외 RMSE는 AR ${fmt(rmse(errors.ar ?? []), 2)}%p, 랜덤워크 ${fmt(rmse(errors.rw ?? []), 2)}%p, 12개월 평균 ${fmt(rmse(errors.avg ?? []), 2)}%p.`,
    findings: [
      `단기 연율(3개월)과 전년동월비의 괴리가 방향 전환의 1차 신호이며, 두 지표를 함께 봐야 한다.`,
      ar ? `AR(1) 절편 ${fmt(ar.intercept, 3)}, ρ=${fmt(rho, 3)}, R²=${fmt(ar.rSquared, 3)}, 잔차 DW=${fmt(ar.dw, 2)}, 잔차 1차 자기상관 ${fmt(ar.residAutocorr1, 3)}.` : "AR 추정 불가.",
      `브렌트유 전년동월비와 전체−근원 PCE 격차의 상관 ${fmt(energyCorr, 3)} (공통 n=${common.length}개월). 에너지 충격은 전체 물가를 움직이지만 근원 지속성과는 구분된다.`,
    ],
    tables: [
      { title: "물가 지표별 상승률", columns: ["지표", "전년동월비", "3개월 연율", "6개월 연율", "역사 백분위", "표본"], rows,
        note: "연준 2% 목표는 전체 PCE 전년동월비에 적용된다. CPI·근원 지표에 같은 목표선을 적용하지 않는다." },
      { title: "12개월 후 근원 PCE 전년동월비 표본 외 평가 (2000년 이후)", columns: ["모형", "RMSE", "MAE", "편향(예측−실현)", "평가 시점"],
        rows: [
          ["AR(1) 반복예측", `${fmt(rmse(errors.ar ?? []), 3)}%p`, `${fmt(mae(errors.ar ?? []), 3)}%p`, `${fmtS(bias(errors.ar ?? []), 3)}%p`, `${errors.ar?.length ?? 0}`],
          ["랜덤워크 (현재 전년동월비 유지)", `${fmt(rmse(errors.rw ?? []), 3)}%p`, `${fmt(mae(errors.rw ?? []), 3)}%p`, `${fmtS(bias(errors.rw ?? []), 3)}%p`, `${errors.rw?.length ?? 0}`],
          ["최근 12개월 평균 (Cleveland식)", `${fmt(rmse(errors.avg ?? []), 3)}%p`, `${fmt(mae(errors.avg ?? []), 3)}%p`, `${fmtS(bias(errors.avg ?? []), 3)}%p`, `${errors.avg?.length ?? 0}`],
        ],
        note: "중첩 구간이라 오차 간 자기상관이 크다. RMSE 차이의 통계적 유의성은 Diebold–Mariano 검정(자기상관 조정) 없이 단정하지 않는다. 최신 수정치 기준이라 실시간 빈티지 평가와 다를 수 있다." },
    ],
    charts: [
      chartFromSeries("전체·근원 PCE 전년동월비", "%", "연준 목표 2%는 전체 PCE 기준.", [
        { key: "headline", label: "전체 PCE", points: headlineYoy },
        { key: "core", label: "근원 PCE", points: coreYoy },
      ]),
      chartFromSeries("근원 PCE 3개월 연율 vs 전년동월비", "%", "단기 연율이 전년동월비보다 먼저 방향을 바꾼다.", [
        { key: "a3", label: "3개월 연율", points: annChange(core, 3) },
        { key: "yoy", label: "전년동월비", points: coreYoy },
      ]),
    ],
    diagnostics: [
      { check: "자기상관", result: ar ? `DW ${fmt(ar.dw, 2)}` : "—", detail: "AR 잔차 자기상관이 남으면 표준오차와 반감기 해석을 제한한다." },
      { check: "단순 기준 비교", result: "수행", detail: "랜덤워크와 12개월 평균을 벤치마크로 강제. 복잡 모형이 이기지 못하면 결론을 보류한다." },
      { check: "미래 정보 편향", result: "주의", detail: "추정 창은 예측 시점까지만 쓰지만 최신 수정치로 평가해 실시간보다 유리할 수 있음. 빈티지 패널 도입 시 재평가 필요." },
      { check: "구조 변화", result: "점검 필요", detail: "2021~2023년 인플레이션 국면이 ρ 추정을 지배할 수 있어 부분 표본 비교가 필요." },
    ],
    limitations: ["식품·휘발유 세부 지수와 주별 휘발유 가격이 없어 Cleveland식 구성요소 나우캐스트는 재현 불가", "기대인플레이션 서베이(SPF) 미보유"],
    missingInputs: ["식품·휘발유 세부 CPI", "EIA 주별 소매 휘발유 가격", "SPF 물가 전망"],
  };
}

// --- Study C: financial conditions and the real economy --------------------

async function studyC(ctx: Ctx): Promise<Study> {
  const pks = ["fred:NFCI", "fred:ANFCI", "fred:BAA10YM", "fred:DFII10", "fred:INDPRO", "fred:PCEC96", "fred:BUSLOANS"];
  const data = await loadSeries(ctx, pks);
  const conditions: { label: string; points: Point[]; unit: string }[] = [
    { label: "NFCI (월말값)", points: monthlyLast(data.get("fred:NFCI") ?? []), unit: "지수" },
    { label: "ANFCI (월말값)", points: monthlyLast(data.get("fred:ANFCI") ?? []), unit: "지수" },
    { label: "Baa 스프레드 BAA10YM", points: monthlyLast(data.get("fred:BAA10YM") ?? []), unit: "%p" },
    { label: "실질금리 DFII10 (월평균)", points: monthlyAvg(data.get("fred:DFII10") ?? []), unit: "%" },
  ];
  const targets: { label: string; points: Point[] }[] = [
    { label: "산업생산", points: monthlyLast(data.get("fred:INDPRO") ?? []) },
    { label: "실질 PCE", points: monthlyLast(data.get("fred:PCEC96") ?? []) },
  ];
  const rows: string[][] = [];
  for (const cond of conditions) {
    for (const target of targets) {
      for (const horizon of [6, 12]) {
        const tMap = toMap(target.points);
        const xs: number[] = [], ys: number[] = [], dates: string[] = [];
        for (const p of cond.points) {
          const now = tMap.get(p.date);
          const future = tMap.get(shiftMonths(p.date, horizon));
          if (fin(now) && fin(future) && now > 0 && future > 0) {
            xs.push(p.value);
            ys.push(((future / now) ** (12 / horizon) - 1) * 100);
            dates.push(p.date);
          }
        }
        const fit = ols(ys, xs.map((v) => [v]));
        const nw = nwSlopeT(ys, xs, horizon);
        const mid = Math.floor(xs.length / 2);
        const firstHalf = corr(xs.slice(0, mid), ys.slice(0, mid));
        const secondHalf = corr(xs.slice(mid), ys.slice(mid));
        rows.push([
          cond.label, `${target.label} 향후 ${horizon}개월 연율`, `${dates[0]?.slice(0, 7) ?? "—"}~ (n=${xs.length})`,
          fmt(corr(xs, ys), 3), fit ? fmtS(fit.slopes[0] ?? null, 3) : "—",
          nw ? fmt(nw.t, 2) : "—", fit ? fmt(fit.rSquared, 3) : "—",
          `${fmt(firstHalf, 2)} / ${fmt(secondHalf, 2)}`,
        ]);
      }
    }
  }
  // Multicollinearity among condition measures on common months.
  const maps = conditions.map((c) => toMap(c.points));
  const common = [...(maps[0]?.keys() ?? [])].filter((d) => maps.every((m) => m.has(d))).sort();
  const pairCorr: string[][] = conditions.map((c, i) => [
    c.label,
    ...conditions.map((_, j) => fmt(corr(
      common.map((d) => maps[i]?.get(d) as number),
      common.map((d) => maps[j]?.get(d) as number),
    ), 2)),
  ]);
  const latest = conditions.map((c) => {
    const last = lastOf(c.points);
    return [c.label, last ? `${fmtS(last.value)} ${c.unit} (${last.date.slice(0, 7)})` : "—",
      `${fmt(pctOf(c.points, last?.value ?? null), 0)}백분위`, `n=${c.points.length}`];
  });
  const nfciLast = lastOf(conditions[0]?.points ?? []);
  return {
    id: "C", code: "연구 C", title: "금융환경과 실물경제",
    question: "금융여건 긴축은 이후 소비·생산 둔화와 통계적으로 연결되는가?",
    priorResearch: [
      { label: "Chicago Fed NFCI 방법론", url: "https://www.chicagofed.org/research/data/nfci/about" },
      { label: "연준 Financial Stability Report 취약성 틀", url: "https://www.federalreserve.gov/publications/2026-november-financial-stability-report-purpose-and-framework.htm" },
    ],
    method: "월별 금융여건 지표(NFCI·ANFCI 월말값, Baa 스프레드, 실질금리 월평균)와 향후 6·12개월 산업생산·실질 PCE 연율 성장의 단순 회귀. 중첩 구간 자기상관을 Newey–West 표준오차(시차=예측 구간)로 조정하고, 표본을 반으로 나눠 구조 안정성을 점검. 다중공선성 때문에 다변량 회귀는 하지 않고 지표 간 상관을 먼저 공개.",
    sample: `공통 월 ${common[0]?.slice(0, 7) ?? "—"}~${common[common.length - 1]?.slice(0, 7) ?? "—"} (n=${common.length})`,
    verdict: `NFCI 최신 ${fmtS(nfciLast?.value ?? null)} (${nfciLast?.date.slice(0, 7) ?? "—"}). 긴축 지표와 향후 실물 성장의 음의 관계는 표에서 확인하되, 인과가 아닌 선행 상관으로 해석한다.`,
    findings: [
      "금융여건 지표들은 서로 강하게 상관되어 있어 개별 계수를 독립 효과로 읽으면 안 된다(아래 상관행렬).",
      "ANFCI는 경기 요인을 제거한 지수라 NFCI와 해석이 다르다. 두 지수의 회귀 결과를 나란히 비교해야 한다.",
      "SLOOS 대출 기준 데이터가 없어 신용 공급 채널은 스프레드·NFCI로만 간접 측정된다.",
    ],
    tables: [
      { title: "금융여건 현재 위치", columns: ["지표", "최신값", "역사 백분위", "표본"], rows: latest,
        note: "NFCI 양수는 역사 평균보다 긴축, 음수는 완화. 백분위는 각 시리즈 전체 표본 기준." },
      { title: "금융여건 → 향후 실물 성장 (단순 회귀)", columns: ["금융여건", "대상", "표본", "상관", "기울기", "NW t", "R²", "전반/후반 상관"],
        rows, note: "기울기 단위: 금융여건 1단위 변화당 향후 성장률 %p. NW t는 중첩 구간 자기상관 조정. 전반/후반 상관이 크게 다르면 구조 변화 신호." },
      { title: "금융여건 지표 간 상관 (다중공선성 점검)", columns: ["지표", ...conditions.map((c) => c.label)], rows: pairCorr,
        note: "상관이 높은 지표를 한 회귀에 함께 넣으면 계수가 불안정해진다. 그래서 단변량 결과를 병기한다." },
    ],
    charts: [
      chartFromSeries("NFCI와 ANFCI", "지수", "양수=긴축. ANFCI는 경기·물가 요인을 제거한 값.", [
        { key: "nfci", label: "NFCI", points: conditions[0]?.points ?? [] },
        { key: "anfci", label: "ANFCI", points: conditions[1]?.points ?? [] },
      ]),
      chartFromSeries("Baa 스프레드와 실질금리", "%p / %", "장기 신용 스프레드(1953년 이후 월별)와 10년 실질금리.", [
        { key: "baa", label: "BAA10YM", points: conditions[2]?.points ?? [] },
        { key: "real", label: "DFII10", points: conditions[3]?.points ?? [] },
      ]),
    ],
    diagnostics: [
      { check: "자기상관(중첩 구간)", result: "조정", detail: "Newey–West 시차를 예측 구간과 같게 설정. 조정 전 t값은 과대평가된다." },
      { check: "다중공선성", result: "공개", detail: "지표 간 상관행렬을 먼저 제시하고 다변량 회귀를 피함." },
      { check: "구조 변화", result: "점검", detail: "전반/후반 부분 표본 상관을 병기." },
      { check: "상관·인과", result: "구분", detail: "금융여건은 경기 기대를 반영하므로 역인과 가능. 식별 전략 없이는 인과 주장 금지." },
    ],
    limitations: ["SLOOS 미보유로 대출 공급 채널 직접 측정 불가", "실질금리는 2003년 이후만 존재해 표본이 짧음"],
    missingInputs: ["SLOOS 대출 기준 순비율", "Z.1 부문별 레버리지"],
  };
}

// --- Study D: market correlation structure ---------------------------------

async function studyD(ctx: Ctx): Promise<Study> {
  const db = ctx.db<typeof schema>();
  const symbols = INSTRUMENTS.map((i) => i.key);
  const rows = await db
    .select({ symbol: schema.priceHistoryCanonical.symbol, date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
    .from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
    .orderBy(asc(schema.priceHistoryCanonical.date));
  const closes = new Map<string, Map<string, number>>(symbols.map((s) => [s, new Map()]));
  for (const row of rows) closes.get(row.symbol)?.set(row.date, row.close);
  const allDates = [...new Set(rows.map((r) => r.date))].sort();
  const commonDates = allDates.filter((d) => symbols.every((s) => closes.get(s)?.has(d)));
  // Log returns on common dates.
  const returns = new Map<string, number[]>(symbols.map((s) => [s, []]));
  const retDates: string[] = [];
  let excludedGapReturns = 0;
  for (let i = 1; i < commonDates.length; i += 1) {
    const prev = commonDates[i - 1] as string, cur = commonDates[i] as string;
    // A return spanning more than a long weekend is a multi-day move;
    // treating it as one day distorts correlation and volatility.
    if ((Date.parse(cur) - Date.parse(prev)) / 86400000 > 4) { excludedGapReturns += 1; continue; }
    retDates.push(cur);
    for (const s of symbols) {
      const a = closes.get(s)?.get(prev) ?? 0, b = closes.get(s)?.get(cur) ?? 0;
      returns.get(s)?.push(a > 0 && b > 0 ? Math.log(b / a) : 0);
    }
  }
  const windowStats = (from: string, to: string) => {
    const idx = retDates.map((d, i) => (d >= from && d <= to ? i : -1)).filter((i) => i >= 0);
    if (idx.length < 40) return null;
    const series = symbols.map((s) => idx.map((i) => returns.get(s)?.[i] ?? 0));
    const matrix = series.map((a) => series.map((b) => corr(a, b) ?? 0));
    let sum = 0, count = 0;
    for (let i = 0; i < symbols.length; i += 1)
      for (let j = i + 1; j < symbols.length; j += 1) { sum += matrix[i]?.[j] ?? 0; count += 1; }
    const eigen = topEigen(matrix);
    const vols = series.map((s) => (stdev(s) ?? 0) * Math.sqrt(252) * 100);
    return {
      n: idx.length, meanCorr: count ? sum / count : null,
      pc1Share: eigen.value / symbols.length, loadings: eigen.vector,
      medianVol: median(vols), matrix,
    };
  };
  const lastDate = retDates[retDates.length - 1] ?? "";
  const start126 = retDates[Math.max(0, retDates.length - 126)] ?? "";
  const regimes: { label: string; from: string; to: string }[] = [
    { label: "전체 표본", from: retDates[0] ?? "", to: lastDate },
    { label: "코로나 충격 (2020-02~2020-04)", from: "2020-02-01", to: "2020-04-30" },
    { label: "인플레이션·긴축 (2022년)", from: "2022-01-01", to: "2022-12-31" },
    { label: `최근 126거래일 (${start126}~)`, from: start126, to: lastDate },
  ];
  const regimeRows = regimes.map((r) => {
    const stats = windowStats(r.from, r.to);
    return [r.label, stats ? `${stats.n}일` : "—", fmt(stats?.meanCorr ?? null, 3),
      stats ? `${fmt(stats.pc1Share * 100, 1)}%` : "—", stats ? `${fmt(stats.medianVol, 1)}%` : "—"];
  });
  const recent = windowStats(start126, lastDate);
  const loadingRows = recent
    ? symbols.map((s, i) => ({ s, loading: recent.loadings[i] ?? 0 }))
        .sort((a, b) => Math.abs(b.loading) - Math.abs(a.loading))
        .slice(0, 10)
        .map((x) => [x.s, fmtS(x.loading, 3)])
    : [];
  // Rolling 126d mean correlation (step 21d) and PC1 share.
  const rolling: Point[] = [];
  const rollingPc1: Point[] = [];
  for (let end = 126; end <= retDates.length; end += 21) {
    const from = retDates[end - 126] as string, to = retDates[end - 1] as string;
    const stats = windowStats(from, to);
    if (stats && fin(stats.meanCorr)) {
      rolling.push({ date: to, value: stats.meanCorr });
      rollingPc1.push({ date: to, value: stats.pc1Share * 100 });
    }
  }
  // Sector beta to SPY (full sample) + vol + max drawdown.
  const spyRet = returns.get("SPY") ?? [];
  const betaRows = symbols.map((s) => {
    const r = returns.get(s) ?? [];
    const fit = s === "SPY" ? null : ols(r, spyRet.map((v) => [v]));
    const prices: Point[] = commonDates.map((d) => ({ date: d, value: closes.get(s)?.get(d) ?? 0 }));
    let peak = -Infinity, worst = 0;
    for (const p of prices) { peak = Math.max(peak, p.value); if (peak > 0) worst = Math.min(worst, (p.value / peak - 1) * 100); }
    const totalRet = prices.length > 1 ? ((prices[prices.length - 1]?.value ?? 0) / (prices[0]?.value ?? 1) - 1) * 100 : null;
    return [s, s === "SPY" ? "1.00 (기준)" : fmt(fit?.slopes[0] ?? null, 2),
      s === "SPY" ? "—" : fmt(fit?.rSquared ?? null, 2),
      `${fmt((stdev(r) ?? 0) * Math.sqrt(252) * 100, 1)}%`, `${fmt(worst, 1)}%`, `${fmtS(totalRet, 0)}%`];
  });
  // Event study around stored historical events (SPY, ±5 trading days vs prior 60d mean).
  const events = await db.select().from(schema.historicalEvents).orderBy(asc(schema.historicalEvents.eventDate));
  const eventRows: string[][] = [];
  const eventAbnormals: number[] = [];
  for (const ev of events.slice(-14)) {
    const idx = retDates.findIndex((d) => d >= ev.eventDate);
    if (idx < 65 || idx + 5 >= retDates.length) continue;
    // Base window ends before the event window starts; including the
    // pre-event days in the base would contaminate the benchmark.
    const base = mean(spyRet.slice(idx - 65, idx - 5)) ?? 0;
    const window = spyRet.slice(idx - 5, idx + 6);
    const cum = window.reduce((s, v) => s + (v - base), 0) * 100;
    eventAbnormals.push(cum);
    eventRows.push([ev.eventDate, ev.titleKo.slice(0, 42), `${fmtS(cum, 2)}%`]);
  }
  const full = windowStats(retDates[0] ?? "", lastDate);
  return {
    id: "D", code: "연구 D", title: "금융시장의 상관구조",
    question: "24개 자산의 상관구조는 국면마다 어떻게 달라지며, 공통 요인은 얼마나 지배적인가?",
    priorResearch: [
      { label: "OFR FSI 동적 주성분 방법론", url: "https://www.financialresearch.gov/financial-stress-index/" },
      { label: "Kenneth French 요인 구성 규칙", url: "https://mba.tuck.dartmouth.edu/pages/faculty/Ken.french/Data_Library/f-f_5_factors_2x3.html" },
      { label: "Chicago Fed NFCI 공통요인", url: "https://www.chicagofed.org/research/data/nfci/about" },
    ],
    method: "24개 자산 공통 거래일 로그수익률(가격수익률, 배당 제외, 4일 초과 간격 수익률 제외). 126거래일 이동 상관행렬의 평균 상관·최대 고유값 비중(PC1)·중앙값 변동성을 추적하고, 국면별 구조와 SPY 대비 베타·R²·최대 낙폭을 계산. 사건 반응은 저장된 역사 사건 전후 ±5거래일 누적 초과수익률(직전 60일 평균 차감).",
    sample: `공통 거래일 ${commonDates[0] ?? "—"}~${lastDate} (수익률 n=${retDates.length}일, 자산 ${symbols.length}개)`,
    verdict: `최근 126일 평균 상관 ${fmt(recent?.meanCorr ?? null, 3)}, PC1 비중 ${fmt((recent?.pc1Share ?? 0) * 100, 1)}%. 전체 표본 평균 상관 ${fmt(full?.meanCorr ?? null, 3)}, PC1 ${fmt((full?.pc1Share ?? 0) * 100, 1)}%.`,
    findings: [
      "위기 국면에서 평균 상관과 PC1 비중이 함께 오르면 분산 효과가 약해지는 구조 변화로 해석한다(국면 표 비교).",
      "PC1 적재량이 큰 자산일수록 공통 요인에 민감하다. 채권·달러·변동성 ETF의 부호가 주식과 반대인지 확인한다.",
      eventAbnormals.length
        ? `역사 사건 ${eventAbnormals.length}건의 SPY 누적 초과수익률 중앙값 ${fmtS(median(eventAbnormals), 2)}% (±5일). 사건 선정 편향 때문에 평균 효과를 일반화하지 않는다.`
        : "저장된 역사 사건이 없어 사건 반응 분석을 보류한다.",
    ],
    tables: [
      { title: "국면별 상관구조", columns: ["국면", "표본", "평균 상관", "PC1 비중", "중앙값 변동성(연율)"], rows: regimeRows,
        note: "평균 상관은 24개 자산 쌍별 상관의 평균. PC1 비중은 상관행렬 최대 고유값/24." },
      { title: "최근 126일 PC1 적재량 상위 10개", columns: ["자산", "적재량"], rows: loadingRows,
        note: "적재량 부호는 임의적이며 상대 부호만 의미가 있다." },
      { title: "자산별 시장 노출·변동성·낙폭 (전체 표본)", columns: ["자산", "SPY 베타", "R²", "변동성(연율)", "최대 낙폭", "기간 가격수익률"], rows: betaRows,
        note: "배당 제외 가격수익률. ETF는 지수 자체가 아니며 추종 오차·비용이 포함된다. 표본은 현재 상장 자산만으로 생존자 편향이 있다." },
      ...(eventRows.length ? [{
        title: "역사 사건 전후 SPY 누적 초과수익률 (±5거래일)", columns: ["사건일", "사건", "누적 초과수익률"], rows: eventRows,
        note: "기준 수익률은 사건 창과 겹치지 않는 직전 60거래일 평균. 사건일과 최초 공개일이 다를 수 있어 반응 시점 해석에 주의.",
      }] : []),
    ],
    charts: [
      chartFromSeries("이동 평균 상관 (126거래일)", "상관", "21거래일 간격으로 계산.", [
        { key: "corr", label: "평균 쌍별 상관", points: rolling },
      ]),
      chartFromSeries("PC1 비중 (126거래일)", "%", "상관행렬 최대 고유값이 전체 분산에서 차지하는 비중.", [
        { key: "pc1", label: "PC1 비중", points: rollingPc1 },
      ]),
    ],
    diagnostics: [
      { check: "생존자 편향", result: "존재", detail: "현재 24개 자산만 포함. 상장폐지·교체 이력이 없어 과거 구조가 과소 추정될 수 있음." },
      { check: "가격 조정", result: "명시", detail: "종가 기준 가격수익률. 배당·분할 조정 여부가 제공처 공표값에 의존하므로 총수익률로 해석 금지." },
      { check: "표본 안정성", result: "점검", detail: "126일 창에서 24×24 상관행렬은 추정 오차가 큼. 국면 비교는 방향성으로만 해석." },
      { check: "다중검정", result: "주의", detail: "276개 쌍별 상관을 개별 검정하지 않고 평균·PC1 요약만 사용." },
    ],
    limitations: ["약 10년 일봉으로 2008년 위기 국면 포함 불가", "요인 수익률(French) 미보유로 시장·산업 요인 노출은 SPY 단일 요인까지만 추정"],
    missingInputs: ["Kenneth French 요인·산업 포트폴리오", "배당 조정 가격", "전체 시장·상장폐지 데이터"],
  };
}

// --- Study E: company growth and market value ------------------------------

async function studyE(ctx: Ctx): Promise<Study> {
  const db = ctx.db<typeof schema>();
  // Every company with stored XBRL facts is in scope; the table shows the
  // 25 largest by market cap so it stays readable as coverage grows to
  // the whole constituent list.
  const [factAgg, members] = await Promise.all([
    db
      .select({ ticker: schema.companyFinancials.ticker, count: sql<number>`count(*)` })
      .from(schema.companyFinancials)
      .groupBy(schema.companyFinancials.ticker),
    db.select().from(schema.universeMembers),
  ]);
  const capBySymbol = new Map(members.map((m) => [m.symbol, m.marketCap ?? -1]));
  const storedTickers = factAgg
    .filter((r) => Number(r.count) > 0)
    .map((r) => r.ticker)
    .sort((a, b) => (capBySymbol.get(b) ?? -1) - (capBySymbol.get(a) ?? -1));
  const tickers = (storedTickers.length ? storedTickers : ["NVDA", "AAPL", "MSFT"]).slice(0, 25);
  const priceRows = await db
    .select({ symbol: schema.priceHistoryCanonical.symbol, date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
    .from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, tickers))
    .orderBy(asc(schema.priceHistoryCanonical.date));
  const latestPrice = new Map<string, Point>();
  for (const row of priceRows) latestPrice.set(row.symbol, { date: row.date, value: row.close });

  const rows: string[][] = [];
  const findings: string[] = [];
  for (const ticker of tickers) {
    const { metrics } = await loadNormalizedFinancials(ctx, ticker);
    const byId = new Map(metrics.map((m) => [m.id, m]));
    const annual = (id: string) => byId.get(id)?.annualHistory ?? [];
    const latestAnnual = (id: string) => byId.get(id)?.latestAnnual ?? null;
    const rev = annual("revenue");
    const revLast = rev[rev.length - 1] ?? null;
    const cagr = (years: number) => {
      const past = rev[rev.length - 1 - years];
      if (!revLast || !past || past.value <= 0) return null;
      // Verify the entries really span `years` fiscal years.
      const spanYears = (Date.parse(revLast.periodEnd) - Date.parse(past.periodEnd)) / (365.25 * 86400000);
      return Math.abs(spanYears - years) < 0.6
        ? ((revLast.value / past.value) ** (1 / years) - 1) * 100 : null;
    };
    const margin = (id: string) => {
      const v = latestAnnual(id);
      return v && revLast && v.periodEnd === revLast.periodEnd && revLast.value !== 0
        ? (v.value / revLast.value) * 100 : null;
    };
    // Period matching: ratios only combine facts from the same annual
    // period end. Mixing the latest value of each concept regardless of
    // period silently compares different fiscal years.
    const annualAt = (id: string) =>
      revLast ? annual(id).find((v) => v.periodEnd === revLast.periodEnd)?.value ?? null : null;
    const ocf = annualAt("operating_cash_flow");
    const capex = annualAt("capex_productive") ?? annualAt("capex_ppe");
    const fcf = fin(ocf) && fin(capex) ? ocf - capex : null;
    const equityMetric = byId.get("equity");
    const equityAtPeriod = revLast && equityMetric?.latestInstant?.periodEnd === revLast.periodEnd
      ? equityMetric.latestInstant.value : null;
    const equity = equityAtPeriod;
    const netIncome = annualAt("net_income");
    const liabilitiesMetric = byId.get("liabilities");
    const liabilities = revLast && liabilitiesMetric?.latestInstant?.periodEnd === revLast.periodEnd
      ? liabilitiesMetric.latestInstant.value : null;
    const sbc = annualAt("share_based_comp");
    const shares = byId.get("shares_outstanding")?.latestInstant?.value ?? null;
    const price = latestPrice.get(ticker) ?? null;
    const mktCap = price && fin(shares) ? price.value * shares : null;
    const eps = latestAnnual("eps_diluted")?.value ?? null;
    const diluted = annual("diluted_shares");
    const dilutedLast = diluted[diluted.length - 1];
    const dilutedPast = diluted[diluted.length - 6];
    const dilutedChange = dilutedLast && dilutedPast && dilutedPast.value > 0
      && Math.abs((Date.parse(dilutedLast.periodEnd) - Date.parse(dilutedPast.periodEnd)) / (365.25 * 86400000) - 5) < 0.6
      ? ((dilutedLast.value / dilutedPast.value) - 1) * 100 : null;
    rows.push([
      ticker,
      revLast ? `${fmt(revLast.value / 1e9, 1)}십억$ (${revLast.periodEnd})` : "—",
      `${fmtS(cagr(5), 1)}% / ${fmtS(cagr(10), 1)}%`,
      `${fmt(margin("gross_profit"), 1)}% / ${fmt(margin("operating_income"), 1)}% / ${fmt(margin("net_income"), 1)}%`,
      fcf !== null && revLast ? `${fmt(fcf / 1e9, 1)}십억$ (${fmt((fcf / revLast.value) * 100, 1)}%)` : "—",
      fin(netIncome) && fin(equity) && equity !== 0 ? `${fmt((netIncome / equity) * 100, 1)}%` : "—",
      fin(liabilities) && fin(equity) && equity !== 0 ? fmt(liabilities / equity, 2) : "—",
      fin(sbc) && revLast ? `${fmt((sbc / revLast.value) * 100, 1)}%` : "—",
      `${fmtS(dilutedChange, 1)}%`,
      mktCap ? `${fmt(mktCap / 1e12, 2)}조$` : "—",
      mktCap && revLast ? fmt(mktCap / revLast.value, 1) : "—",
      price && fin(eps) && eps !== 0 ? fmt(price.value / eps, 1) : "—",
      mktCap && fcf !== null ? `${fmt((fcf / mktCap) * 100, 2)}%` : "—",
    ]);
    findings.push(
      `${ticker}: 매출 5년 CAGR ${fmtS(cagr(5), 1)}%, 영업이익률 ${fmt(margin("operating_income"), 1)}%, ` +
      `P/S ${mktCap && revLast ? fmt(mktCap / revLast.value, 1) : "—"}배, FCF 수익률 ${mktCap && fcf !== null ? `${fmt((fcf / mktCap) * 100, 2)}%` : "—"} ` +
      `(주가 ${price ? `${fmt(price.value)}달러, ${price.date}` : "없음"}).`,
    );
  }
  const coverageNote = `재무 보유 ${storedTickers.length}개 기업 중 시가총액 상위 ${tickers.length}개를 표로 표시`;
  return {
    id: "E", code: "연구 E", title: "기업 성장과 시장 가치",
    question: "재무 보유 기업들의 성장·수익성·현금흐름은 현재 시장 가치와 어떤 관계인가?",
    priorResearch: [
      { label: "Damodaran 내포 프리미엄·가치평가 데이터", url: "https://pages.stern.nyu.edu/~adamodar/podcasts/valspr23/session6slides.pdf" },
      { label: "Kenneth French 수익성·투자 요인 구성", url: "https://mba.tuck.dartmouth.edu/pages/faculty/Ken.french/Data_Library/f-f_5_factors_2x3.html" },
    ],
    method: "SEC Company Facts 정규화 재무(개념 연결·충돌 검사 적용)의 연간 이력으로 성장률·마진·FCF(영업현금흐름−자본적 지출)·ROE·부채비율·주식보상 비중을 계산. 시장 가치는 최신 종가×유통주식 수, 배수는 최신 연간 매출·희석 EPS 기준. 회계연도와 달력연도를 구분하고 제출일 기준 최신 공시를 사용.",
    sample: `${coverageNote}, 연간 재무 이력과 최신 종가`,
    verdict: findings[0] ?? "데이터 부족",
    findings: [`${coverageNote}합니다. 아래는 시가총액 상위 기업의 개별 수치입니다.`, ...findings.slice(0, 5)],
    tables: [{
      title: "성장·수익성·현금흐름·가치평가",
      columns: ["기업", "연간 매출", "매출 CAGR 5년/10년", "마진 총/영업/순", "FCF (매출 대비)", "ROE", "부채/자본", "주식보상/매출", "희석주식 5년 변화", "시가총액", "P/S", "P/E", "FCF 수익률"],
      rows,
      note: "FCF·ROE·부채비율·주식보상 비중은 매출과 같은 연간 기간말 사실끼리만 결합하고, 기간이 맞지 않으면 —로 표시한다. FCF는 영업현금흐름에서 생산자산 자본적 지출(없으면 유형자산)을 차감. P/E는 최신 연간 희석 EPS 기준이라 분기 실적 반영 시점과 다를 수 있다. 주식보상은 현금 지출이 아니지만 희석을 통해 주주 비용이 된다.",
    }],
    charts: [],
    diagnostics: [
      { check: "XBRL 개념 충돌", result: "검사 적용", detail: "정규화 단계에서 후보 개념 충돌·수정 공시를 표시하며 충돌 수치는 자동 병합하지 않음." },
      { check: "회계연도 차이", result: "명시", detail: "비달력 회계연도 기업이 섞여 있어 기업 간 같은 '최신 연간'이라도 기간말이 다름을 표에 표기." },
      { check: "가치평가 해석", result: "주의", detail: "배수는 성장 기대를 내포한 가격이며 저평가/고평가 단정 근거가 아님. 내포 성장 역산은 별도 모형 필요." },
      { check: "생존자 편향", result: "존재", detail: `현재 구성종목 중 재무 보유 ${storedTickers.length}개 기업 기준. 상장폐지·지수 제외 기업이 빠져 산업 전체로 일반화 금지.` },
    ],
    limitations: ["애널리스트 전망·지수 배당 데이터가 없어 내포 ERP 역산 불가", "사업부별 수치는 Company Facts 연결 기준에 포함되지 않음"],
    missingInputs: ["산업별 배수·베타(Damodaran)", "이익 전망 컨센서스"],
  };
}

// ---------------------------------------------------------------------------
// Data audit: coverage, measured vs estimated API calls, utilization matrix
// ---------------------------------------------------------------------------

const STUDY_SERIES: Record<string, string[]> = {
  "연구 A 경기순환": ["fred:PAYEMS", "fred:INDPRO", "fred:PCEC96", "fred:RSAFS", "fred:UNRATE", "fred:ICSA", "fred:CFNAI", "fred:GDPC1", "fred:USREC", "fred:T10Y3M", "fred:PERMIT"],
  "연구 B 인플레이션": ["fred:PCEPILFE", "fred:PCEPI", "fred:CPILFESL", "fred:CPIAUCSL", "fred:DCOILBRENTEU"],
  "연구 C 금융환경": ["fred:NFCI", "fred:ANFCI", "fred:BAA10YM", "fred:DFII10", "fred:INDPRO", "fred:PCEC96"],
  "보고서·화면 분석": ["fred:DGS10", "fred:DGS2", "fred:DFII10", "fred:T10YIE", "fred:BAMLH0A0HYM2", "fred:BAMLC0A0CM", "fred:VIXCLS", "fred:STLFSI4", "fred:WALCL", "fred:M2SL", "fred:DTWEXBGS", "fred:DEXKOUS", "fred:DCOILWTICO", "bea:GDP_GROWTH_Q", "bea:CORE_PCE_PRICE_M", "bea:PCE_PRICE_M", "bls:CUSR0000SA0", "bls:LNS14000000"],
};

const auditSchema = z.object({
  totals: z.array(z.object({ label: z.string(), value: z.string(), detail: z.string() })),
  providerRows: z.array(z.array(z.string())),
  callRows: z.array(z.array(z.string())),
  utilizationRows: z.array(z.array(z.string())),
  unusedSeries: z.array(z.string()),
  missingNeeded: z.array(z.string()),
  vintageRows: z.array(z.array(z.string())),
});

async function buildAudit(ctx: Ctx): Promise<z.infer<typeof auditSchema>> {
  const db = ctx.db<typeof schema>();
  const seriesAgg = await db
    .select({
      seriesPk: schema.indicatorObservations.seriesPk,
      count: sql<number>`count(*)`,
      first: sql<string>`min(${schema.indicatorObservations.periodDate})`,
      last: sql<string>`max(${schema.indicatorObservations.periodDate})`,
      releaseKnown: sql<number>`sum(case when ${schema.indicatorObservations.releaseDate} is not null then 1 else 0 end)`,
    })
    .from(schema.indicatorObservations)
    .groupBy(schema.indicatorObservations.seriesPk);
  const aggMap = new Map(seriesAgg.map((r) => [r.seriesPk, r]));
  const totalObs = seriesAgg.reduce((s, r) => s + Number(r.count), 0);

  const byProvider = new Map<string, { series: number; obs: number; first: string; last: string }>();
  for (const def of SERIES_CATALOG) {
    const agg = aggMap.get(seriesPk(def));
    const cur = byProvider.get(def.provider) ?? { series: 0, obs: 0, first: "9999", last: "" };
    cur.series += 1;
    cur.obs += Number(agg?.count ?? 0);
    if (agg?.first && agg.first < cur.first) cur.first = agg.first;
    if (agg?.last && agg.last > cur.last) cur.last = agg.last;
    byProvider.set(def.provider, cur);
  }
  const providerRows = [...byProvider.entries()].map(([provider, v]) => [
    provider.toUpperCase(), `${v.series}개`, v.obs.toLocaleString("ko-KR"),
    v.first === "9999" ? "—" : v.first, v.last || "—",
  ]);

  // Measured calls: provider_logs rows (one per logged attempt/batch).
  // Estimated calls: operation_runs.api_calls (declared per job). The two
  // are reported separately; neither is presented as the other.
  const logAgg = await db
    .select({
      provider: schema.providerLogs.provider,
      attempts: sql<number>`count(*)`,
      successes: sql<number>`sum(case when ${schema.providerLogs.ok} then 1 else 0 end)`,
      lastAt: sql<number>`max(${schema.providerLogs.calledAt})`,
    })
    .from(schema.providerLogs)
    .groupBy(schema.providerLogs.provider);
  const runAgg = await db
    .select({
      jobKey: schema.operationRuns.jobKey,
      runs: sql<number>`count(*)`,
      estimatedCalls: sql<number>`coalesce(sum(${schema.operationRuns.apiCalls}), 0)`,
      agentTasks: sql<number>`coalesce(sum(${schema.operationRuns.agentTasks}), 0)`,
    })
    .from(schema.operationRuns)
    .groupBy(schema.operationRuns.jobKey);
  const callRows: string[][] = [
    ...logAgg.map((r) => [
      `실측 로그 · ${r.provider}`, `${Number(r.attempts).toLocaleString("ko-KR")}회 시도`,
      `성공 ${Number(r.successes).toLocaleString("ko-KR")}회`,
      r.lastAt ? new Date(Number(r.lastAt)).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—",
      "provider_logs 행 수 = 기록된 호출/배치 시도",
    ]),
    ...runAgg.map((r) => [
      `추정 호출량 · 작업 ${r.jobKey}`, `${Number(r.runs).toLocaleString("ko-KR")}회 실행`,
      `추정 API 호출 ${Number(r.estimatedCalls).toLocaleString("ko-KR")}회`,
      `에이전트 작업 ${Number(r.agentTasks).toLocaleString("ko-KR")}회`,
      "작업 선언값 합산(실측 아님)",
    ]),
  ];

  const usedBy = new Map<string, string[]>();
  for (const [use, pks] of Object.entries(STUDY_SERIES))
    for (const pk of pks) usedBy.set(pk, [...(usedBy.get(pk) ?? []), use]);
  const utilizationRows = SERIES_CATALOG.map((def) => {
    const pk = seriesPk(def);
    const agg = aggMap.get(pk);
    const expected = agg && def.frequency === "monthly"
      ? Math.max(1, Math.round((Date.parse(agg.last) - Date.parse(agg.first)) / (30.44 * 86400000)) + 1)
      : null;
    const missingRate = expected && agg ? Math.max(0, (1 - Number(agg.count) / expected) * 100) : null;
    return [
      pk, def.titleKo, def.frequency, def.unit,
      agg ? `${agg.first} ~ ${agg.last}` : "미수집",
      agg ? Number(agg.count).toLocaleString("ko-KR") : "0",
      missingRate !== null ? `${fmt(missingRate, 1)}%` : "—",
      agg && Number(agg.count) > 0 ? `${fmt((Number(agg.releaseKnown) / Number(agg.count)) * 100, 0)}%` : "—",
      usedBy.get(pk)?.join(", ") ?? "화면 표시만",
    ];
  });
  const unusedSeries = SERIES_CATALOG
    .filter((def) => !usedBy.has(seriesPk(def)))
    .map((def) => `${seriesPk(def)} (${def.titleKo})`);

  const vintageAgg = await db
    .select({
      seriesPk: schema.indicatorVintages.seriesPk,
      count: sql<number>`count(*)`,
      periods: sql<number>`count(distinct ${schema.indicatorVintages.periodDate})`,
    })
    .from(schema.indicatorVintages)
    .groupBy(schema.indicatorVintages.seriesPk);
  const vintageRows = vintageAgg
    .sort((a, b) => a.seriesPk.localeCompare(b.seriesPk))
    .map((r) => [r.seriesPk, Number(r.count).toLocaleString("ko-KR"), Number(r.periods).toLocaleString("ko-KR")]);

  const priceAgg = await db
    .select({ symbols: sql<number>`count(distinct ${schema.priceHistory.symbol})`, rows: sql<number>`count(*)` })
    .from(schema.priceHistory); // raw-count: stored rows
  const factAgg = await db
    .select({ tickers: sql<number>`count(distinct ${schema.companyFinancials.ticker})`, rows: sql<number>`count(*)` })
    .from(schema.companyFinancials);
  const newsAgg = await db.select({ rows: sql<number>`count(*)` }).from(schema.newsEvents);
  const coverageAgg = await db.select({ rows: sql<number>`count(*)` }).from(schema.coverageAudit);

  return {
    totals: [
      { label: "지표 시리즈", value: `${SERIES_CATALOG.length}개`, detail: `관측 ${totalObs.toLocaleString("ko-KR")}건` },
      { label: "가격 이력", value: `${Number(priceAgg[0]?.symbols ?? 0)}종목`, detail: `${Number(priceAgg[0]?.rows ?? 0).toLocaleString("ko-KR")}거래일 행` },
      { label: "기업 재무 사실", value: `${Number(factAgg[0]?.tickers ?? 0)}개 기업`, detail: `${Number(factAgg[0]?.rows ?? 0).toLocaleString("ko-KR")}건 XBRL 사실` },
      { label: "빈티지", value: `${vintageAgg.length}개 시리즈`, detail: `${vintageAgg.reduce((s, r) => s + Number(r.count), 0).toLocaleString("ko-KR")}행` },
      { label: "검증 뉴스", value: `${Number(newsAgg[0]?.rows ?? 0)}건`, detail: "사건 단위 저장" },
      { label: "커버리지 감사", value: `${Number(coverageAgg[0]?.rows ?? 0)}행`, detail: "원자료 범위 대조" },
    ],
    providerRows, callRows, utilizationRows, unusedSeries,
    missingNeeded: [
      "SLOOS 대출 기준 순비율 — 연구 C 신용 공급 채널",
      "ACM 기간 프리미엄 — 금리 분해",
      "Kenneth French 요인 수익률 — 요인 노출",
      "SPF 전망 — 전망 평가 벤치마크",
      "식품·휘발유 세부 물가와 주별 휘발유 가격 — 물가 나우캐스트",
      "Z.1 부문별 대차대조표 — 취약성 분석",
      "배당 조정 가격·총수익률 — 자산 수익률 정확도",
    ],
    vintageRows,
  };
}

// ---------------------------------------------------------------------------
// Hypotheses seed (the five initial studies) + workspace assembly
// ---------------------------------------------------------------------------

const HYPOTHESIS_SEED = [
  { id: "H-A1", study: "A", question: "모멘텀 합성지수와 수익률곡선은 침체 국면을 사전에 구분하는가?",
    priorResearch: "GDPNow 브리지·요인 접근, Estrella–Trubin 수익률곡선 프로빗",
    mechanism: "금리 역전은 통화긴축과 기대 둔화를, 고용·생산 모멘텀 약화는 실물 둔화를 반영",
    requiredData: "PAYEMS·INDPRO·PCEC96·UNRATE·CFNAI·T10Y3M·USREC",
    method: "z-score 합성, 프로빗 재추정, AUC·Brier·표본 외 평가",
    competing: "기간 프리미엄 압축으로 곡선 신호가 약해졌다는 설명" },
  { id: "H-B1", study: "B", question: "근원 인플레이션 지속성은 단순 기준 모형보다 잘 예측되는가?",
    priorResearch: "Cleveland Fed 단순 구성요소 모형의 실시간 강건성",
    mechanism: "임금·서비스 가격의 경직성이 월간 상승률 자기상관을 만든다",
    requiredData: "근원 PCE/CPI, 전체 PCE/CPI, 브렌트유",
    method: "AR(1) 반감기, 확장 표본 12개월 표본 외 RMSE 비교",
    competing: "공급 충격 국면에서는 지속성 자체가 변한다는 설명" },
  { id: "H-C1", study: "C", question: "금융여건 긴축은 이후 6~12개월 실물 둔화를 선행하는가?",
    priorResearch: "NFCI 공통요인, 연준 취약성 틀",
    mechanism: "신용 스프레드 확대와 대출 기준 강화가 소비·투자를 제약",
    requiredData: "NFCI·ANFCI·BAA10YM·DFII10·INDPRO·PCEC96 (SLOOS 결측)",
    method: "단변량 회귀, Newey–West t, 부분 표본 상관",
    competing: "금융여건이 경기 기대를 반영할 뿐 인과가 없다는 설명" },
  { id: "H-D1", study: "D", question: "위기 국면에서 자산 간 상관과 공통 요인 비중이 구조적으로 상승하는가?",
    priorResearch: "OFR FSI 동적 주성분, NFCI 공통요인",
    mechanism: "유동성 수요와 디레버리징이 자산별 요인을 압도",
    requiredData: "24개 자산 일봉 종가",
    method: "126일 이동 상관행렬, 최대 고유값 비중, 국면 비교",
    competing: "변동성 상승만으로 상관이 기계적으로 오른다는 설명" },
  { id: "H-E1", study: "E", question: "고성장 기업의 시장 가치는 현금흐름 수익률보다 성장 지속성에 더 민감한가?",
    priorResearch: "Damodaran 내포 프리미엄, French 수익성·투자 요인",
    mechanism: "높은 배수는 미래 현금흐름 성장 기대를 가격에 반영",
    requiredData: "SEC 정규화 재무, 주가, 유통주식 수",
    method: "CAGR·마진·FCF·배수 분해, 기업 간 비교",
    competing: "금리 하락 등 할인율 요인이 배수 확대의 주원인이라는 설명" },
];

async function seedHypotheses(ctx: Ctx, studies: Study[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  for (const seed of HYPOTHESIS_SEED) {
    const study = studies.find((s) => s.id === seed.study);
    const existing = await db.select().from(schema.researchHypotheses)
      .where(eq(schema.researchHypotheses.id, seed.id)).limit(1);
    if (existing.length === 0) {
      await db.insert(schema.researchHypotheses).values({
        ...seed, result: study?.verdict ?? null,
        counterEvidence: study?.diagnostics.map((d) => `${d.check}: ${d.detail}`).join(" ") ?? null,
        failureCause: null, uncertainty: study?.limitations.join(" ") ?? null,
        status: "testing", createdAt: now, updatedAt: now,
      });
    } else if (study && existing[0]?.result !== study.verdict) {
      // Refresh only the computed result after preserving prior evidence;
      // user edits to status stay.
      const before = existing[0] as typeof schema.researchHypotheses.$inferSelect;
      await snapshotVersion(ctx, "hypothesis", seed.id, {
        ...before,
        createdAt: before.createdAt.toISOString(),
        updatedAt: before.updatedAt.toISOString(),
      }, "연구 엔진 결과 갱신 전 스냅샷");
      await db.update(schema.researchHypotheses)
        .set({ result: study.verdict, updatedAt: now })
        .where(eq(schema.researchHypotheses.id, seed.id));
    }
  }
}

const workspaceSchema = z.object({
  generatedAt: z.string(), asOf: z.string(), stale: z.boolean(),
  headline: z.array(z.object({ label: z.string(), value: z.string(), detail: z.string() })),
  methodologies: z.array(z.object({
    institution: z.string(), model: z.string(), question: z.string(), dataProcessing: z.string(),
    variables: z.string(), modelForm: z.string(), validation: z.string(), forecastEval: z.string(),
    requiredInputs: z.string(), have: z.string(), missing: z.string(), adopt: z.string(), sourceUrl: z.string(),
  })),
  datasets: z.array(z.object({
    name: z.string(), access: z.string(), range: z.string(), terms: z.string(), cost: z.string(),
    size: z.string(), overlap: z.string(), newInfo: z.string(), priority: z.string(), status: z.string(), sourceUrl: z.string(),
  })),
  dataGaps: z.array(z.object({ name: z.string(), reason: z.string(), workaround: z.string() })),
  audit: auditSchema,
  studies: z.array(studySchema),
  validationChecks: z.array(z.object({ check: z.string(), status: z.string(), detail: z.string() })),
  reportLinkage: z.array(z.string()),
});
type Workspace = z.infer<typeof workspaceSchema>;

async function fingerprint(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const obs = await db.select({
    count: sql<number>`count(*)`, maxFetched: sql<number>`max(${schema.indicatorObservations.fetchedAt})`,
  }).from(schema.indicatorObservations);
  const prices = await db.select({ count: sql<number>`count(*)` }).from(schema.priceHistory); // raw-count: stored rows
  const fins = await db.select({
    count: sql<number>`count(*)`,
    tickers: sql<number>`count(distinct ${schema.companyFinancials.ticker})`,
  }).from(schema.companyFinancials);
  return `${Number(obs[0]?.count ?? 0)}:${Number(obs[0]?.maxFetched ?? 0)}:${Number(prices[0]?.count ?? 0)}:${Number(fins[0]?.count ?? 0)}:${Number(fins[0]?.tickers ?? 0)}`;
}

async function generateWorkspace(ctx: Ctx): Promise<Workspace> {
  const studies = [await studyA(ctx), await studyB(ctx), await studyC(ctx), await studyD(ctx), await studyE(ctx)];
  await seedHypotheses(ctx, studies);
  const audit = await buildAudit(ctx);
  const now = new Date();
  const workspace: Workspace = {
    generatedAt: now.toISOString(),
    asOf: now.toISOString().slice(0, 10),
    stale: false,
    headline: studies.map((s) => ({ label: `${s.code} ${s.title}`, value: s.verdict, detail: s.sample })),
    methodologies: METHODOLOGIES,
    datasets: DATASETS,
    dataGaps: DATA_GAPS,
    audit,
    studies,
    validationChecks: [
      { check: "미래 정보 참조 편향", status: "통제·명시", detail: "합성지수는 확장창 표준화, 표본 외 평가는 purge 구간 적용, 분석 도구는 기준일(asOf) 이후 관측을 구조적으로 제외하고 빈티지 보유 시리즈는 당시 값을 사용한다. 빈티지 미보유 시리즈의 수정 이력은 각 연구에 명시." },
      { check: "생존자 편향", status: "존재·명시", detail: "24개 자산과 현재 구성종목 재무는 현재 표본. 상장폐지 데이터가 없어 과거 구조·성과가 과대평가될 수 있음을 연구 D·E에 명시." },
      { check: "허위 회귀(비정상 시계열)", status: "통제", detail: "수준이 아닌 변화율·연율·스프레드로 변환해 회귀. 변환식은 각 연구 방법에 선언." },
      { check: "자기상관", status: "조정", detail: "중첩 구간 회귀는 Newey–West, AR 잔차는 DW로 점검." },
      { check: "구조 변화", status: "점검", detail: "부분 표본 상관·계수 비교를 병기하고 차이가 크면 결론을 제한." },
      { check: "다중공선성", status: "공개", detail: "금융여건 지표 간 상관행렬을 먼저 제시하고 다변량 회귀를 피함." },
      { check: "다중검정", status: "제한", detail: "276개 쌍별 상관을 개별 검정하지 않고 요약 통계만 사용. 지표 탐색 결과는 가설로만 취급." },
      { check: "과적합·표본 외 성능", status: "평가", detail: "프로빗과 인플레이션 모형은 확장 표본 표본 외 평가와 단순 기준 비교를 수행." },
      { check: "상관·인과 혼동", status: "구분", detail: "식별 전략이 없는 관계는 선행 상관으로만 표기하고 인과 주장을 하지 않음." },
      { check: "단순 기준 모형 비교", status: "강제", detail: "기저율·랜덤워크·12개월 평균을 벤치마크로 두고 이기지 못하면 결론 보류." },
    ],
    reportLinkage: [
      "일간 보고서(Daily Market Intelligence): 연구 A 모멘텀·침체확률과 연구 D 상관구조의 최신값을 시장 해석의 근거로 사용",
      "주간 종합 분석: 연구 C 금융여건 회귀와 연구 B 지속성 평가를 역사적 위치 판단에 연결",
      "월간 거시 리뷰(US Macroeconomic Historical Review): 연구 A·B·C의 표본·진단·한계를 그대로 인용하고 엔진 실행 스냅샷 날짜를 명기",
      "금융 리스크 평가: 연구 C·D의 범주별 신호와 상충 신호를 병기하며 종합 점수는 만들지 않음",
    ],
  };
  const db = ctx.db<typeof schema>();
  await db.insert(schema.instituteRuns).values({
    id: `institute:${now.toISOString()}`,
    asOf: workspace.asOf,
    generatedAt: now,
    payloadJson: JSON.stringify(workspace),
    dataFingerprint: await fingerprint(ctx),
  });
  const old = await db.select({ id: schema.instituteRuns.id }).from(schema.instituteRuns)
    .orderBy(desc(schema.instituteRuns.generatedAt)).limit(100).offset(12);
  if (old.length) await db.delete(schema.instituteRuns)
    .where(inArray(schema.instituteRuns.id, old.map((r) => r.id)));
  invalidate(ctx, "institute");
  return workspace;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const hypothesisSchema = z.object({
  id: z.string(), study: z.string(), question: z.string(), priorResearch: z.string(),
  mechanism: z.string(), requiredData: z.string(), method: z.string(), competing: z.string(),
  result: z.string().nullable(), counterEvidence: z.string().nullable(),
  failureCause: z.string().nullable(), uncertainty: z.string().nullable(),
  status: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
const forecastSchema = z.object({
  id: z.number(), hypothesisId: z.string().nullable(), targetLabel: z.string(),
  targetSeries: z.string().nullable(), horizonDate: z.string(), predictedValue: z.number(),
  unit: z.string(), basis: z.string(), vintageNote: z.string(), createdAt: z.string(),
  actualValue: z.number().nullable(), actualDate: z.string().nullable(),
  error: z.number().nullable(), absError: z.number().nullable(),
});
const workspaceResponse = z.object({
  workspace: workspaceSchema,
  hypotheses: z.array(hypothesisSchema),
  forecasts: z.array(forecastSchema),
  forecastSummary: z.object({
    total: z.number(), evaluated: z.number(),
    mae: z.number().nullable(), rmse: z.number().nullable(), bias: z.number().nullable(),
  }),
});

async function loadHypothesesAndForecasts(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const hyps = await db.select().from(schema.researchHypotheses)
    .orderBy(asc(schema.researchHypotheses.id));
  const forecasts = await db.select().from(schema.researchForecasts)
    .orderBy(desc(schema.researchForecasts.id)).limit(200);
  const evaluated = forecasts.filter((f) => f.error !== null);
  return {
    hypotheses: hyps.map((h) => ({
      ...h, createdAt: h.createdAt.toISOString(), updatedAt: h.updatedAt.toISOString(),
    })),
    forecasts: forecasts.map((f) => ({
      id: f.id, hypothesisId: f.hypothesisId, targetLabel: f.targetLabel,
      targetSeries: f.targetSeries, horizonDate: f.horizonDate,
      predictedValue: f.predictedValue, unit: f.unit, basis: f.basis,
      vintageNote: f.vintageNote, createdAt: f.createdAt.toISOString(),
      actualValue: f.actualValue, actualDate: f.actualDate,
      error: f.error, absError: f.absError,
    })),
    forecastSummary: {
      total: forecasts.length, evaluated: evaluated.length,
      mae: evaluated.length ? mean(evaluated.map((f) => Math.abs(f.error as number))) : null,
      rmse: evaluated.length ? Math.sqrt(mean(evaluated.map((f) => (f.error as number) ** 2)) as number) : null,
      bias: evaluated.length ? mean(evaluated.map((f) => f.error as number)) : null,
    },
  };
}

export function createInstituteActions() {
  return {
    getInstituteWorkspace: defineAction({
      description:
        "Returns the Institutional Research Engine workspace: 12-institution methodology survey, full data audit (coverage, measured vs estimated API calls, utilization matrix), dataset expansion feasibility, five quantitative studies (business cycle, inflation persistence, financial conditions, correlation structure, company growth/valuation) computed deterministically from stored data, statistical validation checks, hypotheses and the immutable forecast ledger. Generates and stores a run snapshot on first use and flags it stale when data changed. No external calls.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.instituteRuns)
          .orderBy(desc(schema.instituteRuns.generatedAt)).limit(1);
        let workspace: Workspace;
        const row = rows[0];
        if (row) {
          try {
            workspace = workspaceSchema.parse(JSON.parse(row.payloadJson) as unknown);
            workspace.stale = (await fingerprint(ctx)) !== row.dataFingerprint;
          } catch {
            workspace = await generateWorkspace(ctx);
          }
        } else {
          workspace = await generateWorkspace(ctx);
        }
        return { workspace, ...(await loadHypothesesAndForecasts(ctx)) };
      },
    }),
    runInstituteEngine: defineAction({
      description:
        "Recomputes all five research studies and the data audit from currently stored observations, prices and XBRL facts; stores a new immutable run snapshot; refreshes seeded hypothesis results; returns the workspace. Makes no external calls and does not change refresh schedules.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const workspace = await generateWorkspace(ctx);
        return { workspace, ...(await loadHypothesesAndForecasts(ctx)) };
      },
    }),
    addHypothesis: defineAction({
      description:
        "Adds a research hypothesis with question, prior research, mechanism, required data, method and competing explanation. The hypothesis is stored for later result/counter-evidence recording.",
      request: z.object({
        study: z.string().trim().min(1).max(20),
        question: z.string().trim().min(1).max(500),
        priorResearch: z.string().trim().min(1).max(1000),
        mechanism: z.string().trim().min(1).max(1000),
        requiredData: z.string().trim().min(1).max(1000),
        method: z.string().trim().min(1).max(1000),
        competing: z.string().trim().min(1).max(1000),
      }),
      response: z.object({ ok: z.literal(true), id: z.string() }),
      async handler(ctx, args): Promise<{ ok: true; id: string }> {
        const db = ctx.db<typeof schema>();
        const existing = await db.select({ id: schema.researchHypotheses.id })
          .from(schema.researchHypotheses);
        const id = `H-${args.study.toUpperCase()}${existing.length + 1}`;
        const now = new Date();
        await db.insert(schema.researchHypotheses).values({
          id, study: args.study, question: args.question, priorResearch: args.priorResearch,
          mechanism: args.mechanism, requiredData: args.requiredData, method: args.method,
          competing: args.competing, status: "testing", createdAt: now, updatedAt: now,
        });
        invalidate(ctx, "institute");
        return { ok: true, id };
      },
    }),
    updateHypothesis: defineAction({
      description:
        "Records a hypothesis outcome: status (testing/supported/rejected/inconclusive), result, counter-evidence, failure cause and remaining uncertainty.",
      request: z.object({
        id: z.string().trim().min(1).max(40),
        status: z.enum(["testing", "supported", "rejected", "inconclusive"]),
        result: z.string().trim().max(2000).optional(),
        counterEvidence: z.string().trim().max(2000).optional(),
        failureCause: z.string().trim().max(2000).optional(),
        uncertainty: z.string().trim().max(2000).optional(),
      }),
      response: z.object({ ok: z.literal(true) }),
      async handler(ctx, args): Promise<{ ok: true }> {
        const db = ctx.db<typeof schema>();
        const before = (await db.select().from(schema.researchHypotheses)
          .where(eq(schema.researchHypotheses.id, args.id)).limit(1))[0];
        if (before) {
          await snapshotVersion(ctx, "hypothesis", args.id, {
            ...before,
            createdAt: before.createdAt.toISOString(),
            updatedAt: before.updatedAt.toISOString(),
          }, `상태 변경 전 스냅샷 (→ ${args.status})`);
        }
        await db.update(schema.researchHypotheses).set({
          status: args.status,
          ...(args.result !== undefined ? { result: args.result || null } : {}),
          ...(args.counterEvidence !== undefined ? { counterEvidence: args.counterEvidence || null } : {}),
          ...(args.failureCause !== undefined ? { failureCause: args.failureCause || null } : {}),
          ...(args.uncertainty !== undefined ? { uncertainty: args.uncertainty || null } : {}),
          updatedAt: new Date(),
        }).where(eq(schema.researchHypotheses.id, args.id));
        invalidate(ctx, "institute");
        return { ok: true };
      },
    }),
    addForecast: defineAction({
      description:
        "Records an immutable forecast: target, horizon date, predicted value, basis and the data vintage used. Creation time is stamped by the server; the prediction can never be edited afterwards, only evaluated against the realized actual.",
      request: z.object({
        hypothesisId: z.string().trim().max(40).optional(),
        targetLabel: z.string().trim().min(1).max(200),
        targetSeries: z.string().trim().max(80).optional(),
        horizonDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        predictedValue: z.number().finite(),
        unit: z.string().trim().min(1).max(40),
        basis: z.string().trim().min(1).max(1000),
        vintageNote: z.string().trim().min(1).max(500),
      }),
      response: z.object({ ok: z.literal(true), id: z.number() }),
      async handler(ctx, args): Promise<{ ok: true; id: number }> {
        const db = ctx.db<typeof schema>();
        const inserted = await db.insert(schema.researchForecasts).values({
          hypothesisId: args.hypothesisId || null,
          targetLabel: args.targetLabel,
          targetSeries: args.targetSeries || null,
          horizonDate: args.horizonDate,
          predictedValue: args.predictedValue,
          unit: args.unit, basis: args.basis, vintageNote: args.vintageNote,
          createdAt: new Date(),
        }).returning({ id: schema.researchForecasts.id });
        invalidate(ctx, "institute");
        return { ok: true, id: inserted[0]?.id ?? 0 };
      },
    }),
    recordForecastActual: defineAction({
      description:
        "Records the realized actual for a forecast exactly once and computes the error (actual minus predicted). Rejects a second recording so forecasts cannot be retroactively made to look successful.",
      request: z.object({
        id: z.number().int().positive(),
        actualValue: z.number().finite(),
        actualDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
      response: z.object({ ok: z.literal(true), error: z.number() }),
      async handler(ctx, args): Promise<{ ok: true; error: number }> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.researchForecasts)
          .where(eq(schema.researchForecasts.id, args.id)).limit(1);
        const row = rows[0];
        if (!row) throw new Error("전망 기록을 찾지 못했습니다.");
        if (row.actualValue !== null) throw new Error("이미 실제값이 기록된 전망입니다. 사후 수정은 허용되지 않습니다.");
        const error = args.actualValue - row.predictedValue;
        const updated = await db.update(schema.researchForecasts).set({
          actualValue: args.actualValue, actualDate: args.actualDate,
          evaluatedAt: new Date(), error, absError: Math.abs(error),
        }).where(and(
          eq(schema.researchForecasts.id, args.id),
          isNull(schema.researchForecasts.actualValue),
        )).returning({ id: schema.researchForecasts.id });
        if (updated.length === 0) {
          throw new Error("이미 실제값이 기록된 전망입니다. 사후 수정은 허용되지 않습니다.");
        }
        invalidate(ctx, "institute");
        return { ok: true, error };
      },
    }),
  };
}
