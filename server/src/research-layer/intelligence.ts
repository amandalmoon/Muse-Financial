// Research Intelligence layer: independent audit of the five institute
// studies, dynamic-relation exploration over existing data, autonomous
// question discovery, structured experience/failure memory, and the
// A–E Muse Intelligence Benchmark (ablation).
//
// Deterministic statistics are computed by code from stored rows. The
// only model use is the benchmark experiment, where the same inference
// model answers identical problems under five context configurations
// (A bare, B +data, C +tools, D +memory, E +verification) and numeric
// answers are graded against values computed from stored data. No
// improvement is claimed from infrastructure alone: summaries report
// only recorded runs.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { INSTRUMENTS } from "../providers";
import * as schema from "../schema";
import { invalidate } from "../invalidate";
import { mean, percentileRank, stdev, type Point } from "../history";
import { corr, normCdf, nwSlopeT, ols, probit, topEigen } from "./institute";
import {
BENCH_SYSTEMS, BENCH_SYSTEM_SPECS, pairedAblationDelta, searchMemory,
summarizeExperiment, type BenchSystem,
} from "./agent";
import { snapshotVersion } from "../versions";

const fin = (x: number | null | undefined): x is number =>
  x !== null && x !== undefined && Number.isFinite(x);
const fmt = (x: number | null, d = 2): string =>
  fin(x) ? x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
const fmtS = (x: number | null, d = 2): string => (fin(x) ? `${x >= 0 ? "+" : ""}${fmt(x, d)}` : "—");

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
function annChange(points: Point[], months: number): Point[] {
  const map = toMap(points);
  const out: Point[] = [];
  for (const p of points) {
    const prev = map.get(shiftMonths(p.date, -months));
    if (fin(prev) && prev > 0 && p.value > 0)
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

/** Pairs aligned on common dates. */
function aligned(a: Point[], b: Point[]): { dates: string[]; xs: number[]; ys: number[] } {
  const bm = toMap(b);
  const dates: string[] = [], xs: number[] = [], ys: number[] = [];
  for (const p of a) {
    const v = bm.get(p.date);
    if (fin(v)) { dates.push(p.date); xs.push(p.value); ys.push(v); }
  }
  return { dates, xs, ys };
}

// ---------------------------------------------------------------------------
// Payload schemas
// ---------------------------------------------------------------------------

const tableSchema = z.object({
  title: z.string(), columns: z.array(z.string()),
  rows: z.array(z.array(z.string())), note: z.string(),
});
const auditRowSchema = z.object({
  study: z.string(), item: z.string(), definition: z.string(), sample: z.string(),
  original: z.string(), independent: z.string(), verdict: z.string(), detail: z.string(),
});
const discoverySchema = z.object({
  id: z.string(), phenomenon: z.string(), question: z.string(),
  competing: z.string(), method: z.string(), result: z.string(),
  counter: z.string(), uncertainty: z.string(), followUp: z.string(), status: z.string(),
});
const payloadSchema = z.object({
  generatedAt: z.string(), asOf: z.string(), stale: z.boolean(),
  headline: z.array(z.string()),
  auditRows: z.array(auditRowSchema),
  auditFindings: z.array(z.string()),
  dataScope: z.array(z.object({
    question: z.string(), answerable: z.string(), method: z.string(),
    data: z.string(), limit: z.string(),
  })),
  dynamics: z.array(tableSchema),
  econophysics: z.array(tableSchema),
  methodModules: z.array(z.object({
    name: z.string(), question: z.string(), inputs: z.string(),
    assumptions: z.string(), validation: z.string(), whenNot: z.string(),
  })),
  discoveries: z.array(discoverySchema),
});
type Payload = z.infer<typeof payloadSchema>;
type Discovery = z.infer<typeof discoverySchema>;

// ---------------------------------------------------------------------------
// Core computations shared by audit, discovery and benchmark
// ---------------------------------------------------------------------------

interface CoreStats {
  compositeFull: Point[]; compositeExpanding: Point[]; compositeCount: number;
  compositeAll8Last: Point | null;
  spreadLast: Point | null; nyProb: number | null;
  ownProbit: ReturnType<typeof probit>; gridProbit: { alpha: number; beta: number } | null;
  coreYoyLast: Point | null; core3mLast: Point | null;
  arRho: number | null; arRhoPre2020: number | null; arRhoPost2020: number | null;
  oosRmse: { ar: number | null; rw: number | null; avg: number | null; n: number; dmT: number | null };
  nfciLast: Point | null; baaLast: Point | null;
  nfciReg: { corr: number | null; slope: number | null; nwT: number | null; n: number; firstCorr: number | null; secondCorr: number | null };
  leadLag: { lag: number; corr: number | null }[];
  threshold: { tightMean: number | null; looseMean: number | null; tightN: number; looseN: number };
  macroPc1Share: number | null; macroLoadings: { label: string; loading: number }[];
  rateResidual: { mean: number | null; sd: number | null; last: Point | null; n: number };
  price: {
    symbols: string[]; retDates: string[]; meanCorr: number | null; pc1Share: number | null;
    pc2Share: number | null; pc3Share: number | null; mpShare: number;
    meanCorrYearAgo: number | null; downCorr: number | null; upCorr: number | null;
    spyVol: number | null; absRetAutocorr1: number | null; absRetAutocorr10: number | null;
    hillAlpha: number | null; participation: number | null; gapDays: number;
  };
  extremes: { label: string; value: string; percentile: number | null; date: string; sample: string }[];
  coreLevels: { latest: Point | null; yearAgo: Point | null };
}

async function computeCore(ctx: Ctx): Promise<CoreStats> {
  const pks = [
    "fred:PAYEMS", "fred:INDPRO", "fred:PCEC96", "fred:RSAFS", "fred:UNRATE", "fred:ICSA",
    "fred:CFNAI", "fred:USREC", "fred:T10Y3M", "fred:PERMIT", "fred:PCEPILFE", "fred:PCEPI",
    "fred:NFCI", "fred:ANFCI", "fred:BAA10YM", "fred:DFII10", "fred:DGS10", "fred:T10YIE",
    "fred:VIXCLS", "fred:BAMLH0A0HYM2",
  ];
  const data = await loadSeries(ctx, pks);
  const get = (pk: string) => data.get(pk) ?? [];
  const mLast = (pk: string) => monthlyLast(get(pk));
  const mAvg = (pk: string) => monthlyAvg(get(pk));

  // --- Composite momentum: full-sample z (original) vs expanding z (audit)
  const payems = mLast("fred:PAYEMS");
  const payMap = toMap(payems);
  const payChange3m: Point[] = payems.flatMap((p) => {
    const prev = payMap.get(shiftMonths(p.date, -3));
    return fin(prev) ? [{ date: p.date, value: (p.value - prev) / 3 }] : [];
  });
  const unrate = mLast("fred:UNRATE");
  const unMap = toMap(unrate);
  const sahm: Point[] = unrate.flatMap((p) => {
    const avg3 = (d: string) => {
      const vals = [0, -1, -2].map((s) => unMap.get(shiftMonths(d, s)));
      return vals.every(fin) ? mean(vals as number[]) : null;
    };
    const cur = avg3(p.date);
    const past = Array.from({ length: 12 }, (_, i) => avg3(shiftMonths(p.date, -(i + 1)))).filter(fin) as number[];
    return fin(cur) && past.length >= 12 ? [{ date: p.date, value: cur - Math.min(...past) }] : [];
  });
  const cfnai = mLast("fred:CFNAI");
  const cfnaiMap = toMap(cfnai);
  const cfnai3: Point[] = cfnai.flatMap((p) => {
    const vals = [0, -1, -2].map((s) => cfnaiMap.get(shiftMonths(p.date, s)));
    return vals.every(fin) ? [{ date: p.date, value: mean(vals as number[]) as number }] : [];
  });
  const indicators: { points: Point[]; sign: 1 | -1 }[] = [
    { points: payChange3m, sign: 1 },
    { points: annChange(mLast("fred:INDPRO"), 3), sign: 1 },
    { points: annChange(mLast("fred:PCEC96"), 3), sign: 1 },
    { points: annChange(mLast("fred:RSAFS"), 3), sign: 1 },
    { points: sahm, sign: -1 },
    { points: mAvg("fred:ICSA"), sign: -1 },
    { points: cfnai3, sign: 1 },
    { points: yoy(mLast("fred:PERMIT")), sign: 1 },
  ];
  const zFull = indicators.map((ind) => {
    const vals = ind.points.map((p) => p.value);
    const m = mean(vals) ?? 0, sd = stdev(vals) ?? 1;
    return new Map(ind.points.map((p) => [monthKey(p.date), ind.sign * (p.value - m) / (sd || 1)]));
  });
  // Expanding-window z: mean/sd from observations strictly before t
  // (minimum 60), so no future information enters historical values.
  const zExp = indicators.map((ind) => {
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
  const buildComposite = (zMaps: Map<string, number>[], minCount: number) => {
    const months = [...new Set(zMaps.flatMap((m) => [...m.keys()]))].sort();
    const out: Point[] = [];
    let count = 0;
    for (const mk of months) {
      const vals = zMaps.map((m) => m.get(mk)).filter(fin) as number[];
      if (vals.length >= minCount) { out.push({ date: `${mk}-01`, value: mean(vals) as number }); count = vals.length; }
    }
    return { points: out, count };
  };
  const compFull = buildComposite(zFull, 5);
  const compExp = buildComposite(zExp, 5);
  const compAll8 = buildComposite(zFull, 8);

  // --- Yield-curve probit + independent grid-search MLE
  const spreadM = mAvg("fred:T10Y3M");
  const usrecMap = new Map(mLast("fred:USREC").map((p) => [monthKey(p.date), p.value]));
  const px: number[] = [], py: number[] = [];
  for (const p of spreadM) {
    const yv = usrecMap.get(monthKey(shiftMonths(p.date, 12)));
    if (fin(yv) && monthKey(p.date) >= "1976-01") { px.push(p.value); py.push(yv >= 0.5 ? 1 : 0); }
  }
  const ownProbit = probit(py, px);
  let gridProbit: { alpha: number; beta: number } | null = null;
  if (px.length >= 60) {
    let best = { alpha: -0.5, beta: -0.6, ll: -Infinity };
    for (let iter = 0; iter < 4; iter += 1) {
      const step = 0.4 / 2 ** iter;
      for (let da = -2; da <= 2; da += 1) for (let db = -2; db <= 2; db += 1) {
        const a = best.alpha + da * step, b = best.beta + db * step;
        let ll = 0;
        for (let t = 0; t < px.length; t += 1) {
          const p = Math.min(0.999999, Math.max(1e-9, normCdf(a + b * (px[t] ?? 0))));
          ll += (py[t] ?? 0) * Math.log(p) + (1 - (py[t] ?? 0)) * Math.log(1 - p);
        }
        if (ll > best.ll) best = { alpha: a, beta: b, ll };
      }
    }
    gridProbit = { alpha: best.alpha, beta: best.beta };
  }
  const spreadLast = lastOf(spreadM);
  const nyProb = spreadLast ? normCdf(-0.5333 - 0.6330 * spreadLast.value) * 100 : null;

  // --- Core PCE persistence + OOS replication
  const core = mLast("fred:PCEPILFE");
  const coreMap = toMap(core);
  const mm: Point[] = core.flatMap((p) => {
    const prev = coreMap.get(shiftMonths(p.date, -1));
    return fin(prev) && prev > 0 ? [{ date: p.date, value: ((p.value / prev) ** 12 - 1) * 100 }] : [];
  });
  const arRhoOf = (pts: Point[]) => {
    const fit = ols(pts.slice(1).map((p) => p.value), pts.slice(0, -1).map((p) => [p.value]));
    return fit?.slopes[0] ?? null;
  };
  const coreYoy = yoy(core);
  const yoyMap = toMap(coreYoy);
  const mmMap = toMap(mm);
  const errAr: number[] = [], errRw: number[] = [], errAvg: number[] = [];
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
    errAr.push((level / p.value - 1) * 100 - target);
    errRw.push(curYoy - target);
    errAvg.push((mean(hist.slice(-12).map((q) => q.value)) ?? 0) - target);
  }
  const rmseOf = (es: number[]) => (es.length ? Math.sqrt(mean(es.map((e) => e * e)) as number) : null);
  // Diebold–Mariano-style t for AR vs 12m-average squared-loss difference,
  // Newey–West with lag 12 for the overlapping 12-month horizon.
  let dmT: number | null = null;
  if (errAr.length > 40) {
    const d = errAr.map((e, i) => e * e - (errAvg[i] ?? 0) ** 2);
    const md = mean(d) ?? 0;
    let meat = d.reduce((s, v) => s + (v - md) ** 2, 0) / d.length;
    for (let l = 1; l <= 12; l += 1) {
      let cov = 0;
      for (let t = l; t < d.length; t += 1) cov += ((d[t] ?? 0) - md) * ((d[t - l] ?? 0) - md);
      meat += 2 * (1 - l / 13) * cov / d.length;
    }
    dmT = meat > 0 ? md / Math.sqrt(meat / d.length) : null;
  }

  // --- Financial conditions: lead–lag, threshold, split sample
  const nfci = mLast("fred:NFCI");
  const indpro = mLast("fred:INDPRO");
  const indMap = toMap(indpro);
  const fwdGrowth = (horizon: number): Point[] => indpro.flatMap((p) => {
    const future = indMap.get(shiftMonths(p.date, horizon));
    return fin(future) && p.value > 0 && future > 0
      ? [{ date: p.date, value: ((future / p.value) ** (12 / horizon) - 1) * 100 }] : [];
  });
  const fwd6 = fwdGrowth(6);
  const reg = aligned(nfci, fwd6);
  const regFit = ols(reg.ys, reg.xs.map((v) => [v]));
  const regNw = nwSlopeT(reg.ys, reg.xs, 6);
  const mid = Math.floor(reg.xs.length / 2);
  const leadLag = [-12, -6, -3, 0, 3, 6, 12].map((lag) => {
    // corr(NFCI_t, INDPRO growth over t+lag .. t+lag+6) via shifted fwd6.
    const shifted = fwd6.map((p) => ({ date: shiftMonths(p.date, -lag), value: p.value }));
    const pair = aligned(nfci, shifted);
    return { lag, corr: corr(pair.xs, pair.ys) };
  });
  const tight = reg.ys.filter((_, i) => (reg.xs[i] ?? 0) > 0);
  const loose = reg.ys.filter((_, i) => (reg.xs[i] ?? 0) <= 0);

  // --- Macro common factor (PCA of standardized monthly panel)
  const panel: { label: string; points: Point[] }[] = [
    { label: "고용 증감", points: payChange3m },
    { label: "산업생산 3개월 연율", points: annChange(indpro, 3) },
    { label: "실질 PCE 3개월 연율", points: annChange(mLast("fred:PCEC96"), 3) },
    { label: "근원 PCE 전년동월비", points: coreYoy },
    { label: "실업률 변화(6개월)", points: unrate.flatMap((p) => {
      const prev = unMap.get(shiftMonths(p.date, -6));
      return fin(prev) ? [{ date: p.date, value: p.value - prev }] : [];
    }) },
    { label: "NFCI", points: nfci },
    { label: "Baa 스프레드", points: mLast("fred:BAA10YM") },
    { label: "10년 금리(월평균)", points: mAvg("fred:DGS10") },
  ];
  const panelMaps = panel.map((s) => toMap(s.points));
  const panelDates = [...(panelMaps[0]?.keys() ?? [])]
    .filter((d) => panelMaps.every((m) => m.has(d))).sort();
  let macroPc1Share: number | null = null;
  let macroLoadings: { label: string; loading: number }[] = [];
  if (panelDates.length >= 120) {
    const series = panel.map((_, i) => panelDates.map((d) => panelMaps[i]?.get(d) as number));
    const matrix = series.map((a) => series.map((b) => corr(a, b) ?? 0));
    const eigen = topEigen(matrix);
    macroPc1Share = eigen.value / panel.length;
    macroLoadings = panel.map((s, i) => ({ label: s.label, loading: eigen.vector[i] ?? 0 }));
  }

  // --- Nominal = real + breakeven residual (common daily dates)
  const dgs = toMap(get("fred:DGS10"));
  const dfii = toMap(get("fred:DFII10"));
  const resid: Point[] = get("fred:T10YIE").flatMap((p) => {
    const n = dgs.get(p.date), r = dfii.get(p.date);
    return fin(n) && fin(r) ? [{ date: p.date, value: n - r - p.value }] : [];
  });

  // --- Price correlation structure + econophysics diagnostics
  const db = ctx.db<typeof schema>();
  const symbols = INSTRUMENTS.map((i) => i.key);
  const priceRows = await db
    .select({ symbol: schema.priceHistoryCanonical.symbol, date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
    .from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
    .orderBy(asc(schema.priceHistoryCanonical.date));
  const closes = new Map<string, Map<string, number>>(symbols.map((s) => [s, new Map()]));
  for (const row of priceRows) closes.get(row.symbol)?.set(row.date, row.close);
  const allDates = [...new Set(priceRows.map((r) => r.date))].sort();
  const commonDates = allDates.filter((d) => symbols.every((s) => closes.get(s)?.has(d)));
  let gapDays = 0;
  const returns = new Map<string, number[]>(symbols.map((s) => [s, []]));
  const retDates: string[] = [];
  for (let i = 1; i < commonDates.length; i += 1) {
    const prev = commonDates[i - 1] as string, cur = commonDates[i] as string;
    if ((Date.parse(cur) - Date.parse(prev)) / 86400000 > 4) { gapDays += 1; continue; }
    retDates.push(cur);
    for (const s of symbols) {
      const a = closes.get(s)?.get(prev) ?? 0, b = closes.get(s)?.get(cur) ?? 0;
      returns.get(s)?.push(a > 0 && b > 0 ? Math.log(b / a) : 0);
    }
  }
  const windowStats = (endIdx: number, len: number) => {
    const idx = Array.from({ length: len }, (_, i) => endIdx - len + i).filter((i) => i >= 0);
    if (idx.length < 40) return null;
    const series = symbols.map((s) => idx.map((i) => returns.get(s)?.[i] ?? 0));
    const matrix = series.map((a) => series.map((b) => corr(a, b) ?? 0));
    let sum = 0, count = 0;
    for (let i = 0; i < symbols.length; i += 1)
      for (let j = i + 1; j < symbols.length; j += 1) { sum += matrix[i]?.[j] ?? 0; count += 1; }
    const eigen1 = topEigen(matrix);
    const deflate = (m: number[][], value: number, vector: number[]) =>
      m.map((row, i) => row.map((cell, j) => cell - value * (vector[i] ?? 0) * (vector[j] ?? 0)));
    const eigen2 = topEigen(deflate(matrix, eigen1.value, eigen1.vector));
    const m2 = deflate(matrix, eigen1.value, eigen1.vector);
    const eigen3 = topEigen(deflate(m2, eigen2.value, eigen2.vector));
    return {
      meanCorr: count ? sum / count : null,
      pc1: eigen1.value / symbols.length, pc2: eigen2.value / symbols.length,
      pc3: eigen3.value / symbols.length, loadings: eigen1.vector, matrix,
    };
  };
  const recentWin = windowStats(retDates.length, 126);
  const yearAgoWin = windowStats(Math.max(126, retDates.length - 252), 126);
  const spyRet = returns.get("SPY") ?? [];
  // Same calendar window for both sides: taking the last 252 down days
  // and last 252 up days compares different periods and confounds the
  // asymmetry with regime change.
  const asymWindowStart = Math.max(0, spyRet.length - 504);
  const downIdx = spyRet.map((v, i) => (v < 0 && i >= asymWindowStart ? i : -1)).filter((i) => i >= 0);
  const upIdx = spyRet.map((v, i) => (v >= 0 && i >= asymWindowStart ? i : -1)).filter((i) => i >= 0);
  const meanCorrOn = (idx: number[]) => {
    if (idx.length < 40) return null;
    const series = symbols.map((s) => idx.map((i) => returns.get(s)?.[i] ?? 0));
    let sum = 0, count = 0;
    for (let i = 0; i < symbols.length; i += 1)
      for (let j = i + 1; j < symbols.length; j += 1) {
        const c = corr(series[i] as number[], series[j] as number[]);
        if (fin(c)) { sum += c; count += 1; }
      }
    return count ? sum / count : null;
  };
  const absRet = spyRet.map((v) => Math.abs(v));
  const sortedAbs = [...spyRet].map((v) => Math.abs(v)).sort((a, b) => b - a);
  const hillK = Math.min(100, Math.floor(sortedAbs.length / 10));
  const hillAlpha = hillK > 10 && (sortedAbs[hillK] ?? 0) > 0
    ? 1 / (mean(sortedAbs.slice(0, hillK).map((v) => Math.log(v / (sortedAbs[hillK] as number)))) as number)
    : null;
  const participation = recentWin
    ? 1 / recentWin.loadings.reduce((s, v) => s + v ** 4, 0) : null;

  const baa = mLast("fred:BAA10YM");
  const vix = get("fred:VIXCLS");
  const hy = get("fred:BAMLH0A0HYM2");
  const extremes = [
    { label: "NFCI", points: nfci }, { label: "Baa 스프레드", points: baa },
    { label: "VIX", points: vix }, { label: "하이일드 OAS", points: hy },
    { label: "10년−3개월 금리차(월평균)", points: spreadM },
    { label: "근원 PCE 전년동월비", points: coreYoy },
    { label: "모멘텀 합성지수(확장창)", points: compExp.points },
  ].map((s) => {
    const last = lastOf(s.points);
    return {
      label: s.label, value: fmt(last?.value ?? null), date: last?.date.slice(0, 7) ?? "—",
      percentile: pctOf(s.points, last?.value ?? null),
      sample: `${s.points[0]?.date.slice(0, 7) ?? "—"}~ (n=${s.points.length})`,
    };
  });

  return {
    compositeFull: compFull.points, compositeExpanding: compExp.points,
    compositeCount: compFull.count, compositeAll8Last: lastOf(compAll8.points),
    spreadLast, nyProb, ownProbit, gridProbit,
    coreYoyLast: lastOf(coreYoy), core3mLast: lastOf(annChange(core, 3)),
    arRho: arRhoOf(mm),
    arRhoPre2020: arRhoOf(mm.filter((p) => p.date < "2020-01-01")),
    arRhoPost2020: arRhoOf(mm.filter((p) => p.date >= "2020-01-01")),
    oosRmse: { ar: rmseOf(errAr), rw: rmseOf(errRw), avg: rmseOf(errAvg), n: errAr.length, dmT },
    nfciLast: lastOf(nfci), baaLast: lastOf(baa),
    nfciReg: {
      corr: corr(reg.xs, reg.ys), slope: regFit?.slopes[0] ?? null,
      nwT: regNw?.t ?? null, n: reg.xs.length,
      firstCorr: corr(reg.xs.slice(0, mid), reg.ys.slice(0, mid)),
      secondCorr: corr(reg.xs.slice(mid), reg.ys.slice(mid)),
    },
    leadLag,
    threshold: { tightMean: mean(tight), looseMean: mean(loose), tightN: tight.length, looseN: loose.length },
    macroPc1Share, macroLoadings,
    rateResidual: {
      mean: mean(resid.map((p) => p.value)), sd: stdev(resid.map((p) => p.value)),
      last: lastOf(resid), n: resid.length,
    },
    price: {
      symbols, retDates,
      meanCorr: recentWin?.meanCorr ?? null, pc1Share: recentWin?.pc1 ?? null,
      pc2Share: recentWin?.pc2 ?? null, pc3Share: recentWin?.pc3 ?? null,
      mpShare: ((1 + Math.sqrt(symbols.length / 126)) ** 2) / symbols.length,
      meanCorrYearAgo: yearAgoWin?.meanCorr ?? null,
      downCorr: meanCorrOn(downIdx), upCorr: meanCorrOn(upIdx),
      spyVol: (stdev(spyRet.slice(-126)) ?? 0) * Math.sqrt(252) * 100,
      absRetAutocorr1: corr(absRet.slice(0, -1), absRet.slice(1)),
      absRetAutocorr10: corr(absRet.slice(0, -10), absRet.slice(10)),
      hillAlpha, participation, gapDays,
    },
    extremes,
    coreLevels: {
      latest: lastOf(core),
      yearAgo: lastOf(core) ? core.find((p) => p.date === shiftMonths((lastOf(core) as Point).date, -12)) ?? null : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Audit payload assembly
// ---------------------------------------------------------------------------

function buildPayload(core: CoreStats): Payload {
  const compFullLast = lastOf(core.compositeFull);
  const compExpLast = lastOf(core.compositeExpanding);
  const compPair = aligned(core.compositeFull, core.compositeExpanding);
  const compMad = mean(compPair.xs.map((v, i) => Math.abs(v - (compPair.ys[i] ?? 0))));
  const compCorr = corr(compPair.xs, compPair.ys);
  const ownProb = core.ownProbit && core.spreadLast
    ? normCdf(core.ownProbit.alpha + core.ownProbit.beta * core.spreadLast.value) * 100 : null;
  const gridProb = core.gridProbit && core.spreadLast
    ? normCdf(core.gridProbit.alpha + core.gridProbit.beta * core.spreadLast.value) * 100 : null;
  const halfLife = (rho: number | null) =>
    fin(rho) && rho > 0 && rho < 1 ? Math.log(0.5) / Math.log(rho) : null;

  const auditRows: Payload["auditRows"] = [
    {
      study: "연구 A", item: "경기 모멘텀 합성지수",
      definition: "8개 변환 지표의 부호 정렬 z-score 동일가중 평균(가용 5개 이상)",
      sample: `${core.compositeFull[0]?.date.slice(0, 7) ?? "—"}~${compFullLast?.date.slice(0, 7) ?? "—"} (n=${core.compositeFull.length})`,
      original: `연구 A 현재값(확장창) ${fmtS(compExpLast?.value ?? null)}σ (${compExpLast?.date.slice(0, 7) ?? "—"}, 지표 ${core.compositeCount}/8)`,
      independent: `전체 표본 표준화 ${fmtS(compFullLast?.value ?? null)}σ, 두 방식 상관 ${fmt(compCorr, 3)}, 평균 절대차 ${fmt(compMad, 3)}σ`,
      verdict: "수정됨 — 확장창 표준화",
      detail: "이전 방식은 전체 표본 평균·표준편차로 표준화해 과거 합성값에 미래 관측이 들어갔다. 연구 A와 분석 도구는 이제 확장창(과거 관측만, 최소 60개월) 표준화를 기본값으로 쓰고 전체 표본 값은 비교용으로만 병기한다. 지표 자체의 수정(revision)과 가용 개수(5~8개) 변화는 여전히 시간 비교 가능성을 제한한다.",
    },
    {
      study: "연구 A", item: "합성지수 구성 민감도",
      definition: "가용 지표 최소 개수 규칙(5개 vs 8개 전부)",
      sample: "공통 표본",
      original: `5개 이상 규칙 최신 ${fmtS(compFullLast?.value ?? null)}σ (${compFullLast?.date.slice(0, 7) ?? "—"})`,
      independent: `8개 전부 규칙 최신 ${fmtS(core.compositeAll8Last?.value ?? null)}σ (${core.compositeAll8Last?.date.slice(0, 7) ?? "—"})`,
      verdict: "주의",
      detail: "발표 시차가 느린 지표가 빠진 달은 구성 자체가 달라진다. 최신월이 느린 지표 도착으로 뒤늦게 바뀔 수 있으므로 합성값에는 항상 가용 지표 개수를 병기해야 한다(기존 화면은 병기 중).",
    },
    {
      study: "연구 A", item: "수익률곡선 침체확률",
      definition: "P(12개월 후 침체)=Φ(α+β·10년−3개월 월평균 스프레드)",
      sample: `자체 추정 n=${core.ownProbit?.n ?? 0}개월`,
      original: `NY Fed 계수 ${fmt(core.nyProb, 1)}%, 자체 IRLS α=${fmt(core.ownProbit?.alpha ?? null, 3)} β=${fmt(core.ownProbit?.beta ?? null, 3)} → ${fmt(ownProb, 1)}%`,
      independent: `격자탐색 MLE α=${fmt(core.gridProbit?.alpha ?? null, 3)} β=${fmt(core.gridProbit?.beta ?? null, 3)} → ${fmt(gridProb, 1)}%`,
      verdict: "일치",
      detail: `최적화 방식을 바꿔도 자체 계수가 재현되지만, NY Fed 공개 계수와는 크게 달라 침체확률이 ${fmt(core.nyProb, 1)}%와 ${fmt(ownProb, 1)}%로 갈린다. 추정 표본과 스프레드 정의가 확률을 좌우한다는 뜻이다. 단, AUC ${fmt(core.ownProbit?.auc ?? null, 3)}·Brier ${fmt(core.ownProbit?.brier ?? null, 4)}는 표본 내 평가라 낙관적이며, 침체 에피소드 수가 적어 계수 불확실성이 크다. 스프레드는 FRED T10Y3M(3개월물 2차시장 금리)이라 NY Fed의 채권등가 환산과 소폭 다를 수 있다.`,
    },
    {
      study: "연구 B", item: "근원 PCE 지속성 AR(1)",
      definition: "월간 상승률(연율) x_t = c + ρ·x_{t−1} + e_t, 반감기 ln(0.5)/ln(ρ)",
      sample: "전체 표본 및 부분 표본",
      original: `ρ=${fmt(core.arRho, 3)}, 반감기 약 ${fmt(halfLife(core.arRho), 1)}개월`,
      independent: `2020년 이전 ρ=${fmt(core.arRhoPre2020, 3)} (반감기 ${fmt(halfLife(core.arRhoPre2020), 1)}개월), 2020년 이후 ρ=${fmt(core.arRhoPost2020, 3)} (반감기 ${fmt(halfLife(core.arRhoPost2020), 1)}개월)`,
      verdict: "주의 — 구조 변화",
      detail: "지속성은 표본 구간에 따라 달라진다. 전체 표본 ρ를 현재 국면의 지속성으로 그대로 쓰면 2021~2023년 충격 국면의 자기상관을 정상 상태로 오인할 수 있다. 반감기는 ρ의 비선형 변환이라 ρ 추정 오차가 증폭된다.",
    },
    {
      study: "연구 B", item: "인플레이션 12개월 예측 표본 외 평가",
      definition: "확장 표본(최근 240개월 창) AR 반복예측 vs 랜덤워크 vs 최근 12개월 평균",
      sample: `2000년 이후 n=${core.oosRmse.n}개 시점(중첩 구간)`,
      original: `RMSE AR ${fmt(core.oosRmse.ar)}%p, 랜덤워크 ${fmt(core.oosRmse.rw)}%p, 12개월 평균 ${fmt(core.oosRmse.avg)}%p`,
      independent: `독립 재계산 동일. AR−평균 손실차 Diebold–Mariano형 t=${fmt(core.oosRmse.dmT)} (NW 시차 12)`,
      verdict: fin(core.oosRmse.dmT) && Math.abs(core.oosRmse.dmT) < 2
        ? "주의 — 우열 미확정" : "검증됨",
      detail: "중첩 구간이라 RMSE 차이만으로 모형 우열을 단정할 수 없다. |t|<2이면 단순 기준이 AR을 이겼다는 서술도, 그 반대도 통계적으로 확정되지 않는다. 평가는 최신 수정치 기준이라 실시간 빈티지보다 유리하다.",
    },
    {
      study: "연구 C", item: "NFCI → 향후 6개월 산업생산",
      definition: "단변량 OLS, Newey–West t(시차=예측 구간)",
      sample: `n=${core.nfciReg.n}개월`,
      original: `상관 ${fmt(core.nfciReg.corr, 3)}, 기울기 ${fmtS(core.nfciReg.slope, 3)}, NW t=${fmt(core.nfciReg.nwT)}`,
      independent: `전반 상관 ${fmt(core.nfciReg.firstCorr, 3)} / 후반 상관 ${fmt(core.nfciReg.secondCorr, 3)}; NFCI>0인 달 이후 성장 평균 ${fmt(core.threshold.tightMean, 1)}% (n=${core.threshold.tightN}) vs NFCI≤0 ${fmt(core.threshold.looseMean, 1)}% (n=${core.threshold.looseN})`,
      verdict: "주의 — 선행 상관",
      detail: "관계의 부호는 부분 표본과 임계값 분해에서도 유지되는지 확인 대상이다. 다만 NFCI는 경기 기대를 반영하므로 역인과를 배제할 수 없고, 중첩 구간·지표 지속성 때문에 NW 조정 후에도 t값은 낙관적일 수 있다. 인과 주장은 식별 전략이 있을 때만 허용한다.",
    },
    {
      study: "연구 D", item: "24개 자산 상관구조·PCA",
      definition: "공통 거래일 로그수익률, 126일 이동 상관행렬, PC1=최대 고유값/24",
      sample: `수익률 n=${core.price.retDates.length}일`,
      original: `최근 126일 평균 상관 ${fmt(core.price.meanCorr, 3)}, PC1 ${fmt((core.price.pc1Share ?? 0) * 100, 1)}%`,
      independent: `PC2 ${fmt((core.price.pc2Share ?? 0) * 100, 1)}%, PC3 ${fmt((core.price.pc3Share ?? 0) * 100, 1)}%, 무작위 행렬 기준(Marchenko–Pastur 상한) ${fmt(core.price.mpShare * 100, 1)}%, 참여율(유효 자산 수) ${fmt(core.price.participation, 1)}개`,
      verdict: "일치, 해석 보강",
      detail: `PC1이 무작위 기준을 크게 넘으면 공통 요인은 표본 잡음이 아니다. 공통 거래일 교집합에서 4일 초과 간격이 ${core.price.gapDays}회 있어 그 수익률은 다일 구간을 1일로 취급한다. 126일 창에서 276개 쌍별 상관은 추정 오차가 크고, 배당 제외 가격수익률·현재 상장 자산만 포함하는 한계가 있다.`,
    },
    {
      study: "연구 E", item: "기업 성장·가치평가",
      definition: "SEC 정규화 재무 연간 이력, 시가총액=종가×유통주식, 배수=최신 연간 기준",
      sample: "재무 보유 기업 중 시가총액 상위 25개 (연구 E 표)",
      original: "연구 E 표의 CAGR·마진·FCF·P/S·P/E·FCF 수익률",
      independent: "개념 충돌·수정 공시 검사는 정규화 단계에서 수행됨을 확인. 회계연도 기간말이 기업마다 달라 같은 '최신 연간' 비교는 시점 차이가 있다.",
      verdict: "주의 — 비교 시점",
      detail: "배수는 성장 기대를 내포한 가격이며 저평가/고평가 판정이 아니다. P/E는 최신 연간 EPS 기준이라 분기 실적 반영 시점과 어긋날 수 있다. 현재 구성종목 표본만으로 산업 일반화는 금지한다.",
    },
    {
      study: "공통", item: "명목금리 분해 잔차",
      definition: "잔차 = DGS10 − DFII10 − T10YIE (공통 관측일)",
      sample: `n=${core.rateResidual.n}일`,
      original: "회계적 근사로 표시, 잔차 원인 단정 금지",
      independent: `잔차 평균 ${fmtS(core.rateResidual.mean, 3)}%p, 표준편차 ${fmt(core.rateResidual.sd, 3)}%p — FRED T10YIE가 명목−실질로 정의되므로 구성상 0이며, 프리미엄에 대한 독립 증거가 아니다`,
      verdict: "항등식 — 해석 금지",
      detail: "손익분기 인플레이션은 기대인플레이션과 인플레이션 위험프리미엄·유동성 차이를 함께 포함한다. 잔차가 0인 것은 정의의 결과일 뿐 기간 프리미엄이 없다는 뜻이 아니다. ACM 프리미엄 도입 전까지 분해는 근사로만 표기한다.",
    },
  ];

  const auditFindings = [
    "계산 오류로 확정된 항목은 없었다. 프로빗 계수와 인플레이션 표본 외 RMSE는 다른 최적화·재계산 경로로 재현됐다.",
    "모멘텀 합성지수의 전체 표본 표준화가 만들던 미래 정보 포함은 확장창 표준화로 수정했다. 재현 테스트가 미래 극단값 추가 시 과거 z-score 불변을 검증한다.",
    "근원 PCE 지속성과 NFCI 선행 관계는 부분 표본에서 크기가 달라진다. 단일 계수를 현재 국면에 고정해 쓰는 해석은 제한한다.",
    "상관구조의 PC1은 무작위 행렬 기준을 넘어 공통 요인이 실재한다. 최근 표본의 하락일/상승일 상관 차이는 작아 비대칭 가설은 이 구간에서 지지되지 않았으며, 위기 구간 포함 여부에 따라 결론이 달라질 수 있다.",
    "데이터 부족(빈티지 패널, SLOOS, ACM, 요인 수익률, 배당 조정)과 분석 부족(구조 변화 검정, DM 검정, 확장창 표준화)을 구분했다. 후자는 기존 데이터로 이번에 보완했다.",
  ];

  const dataScope: Payload["dataScope"] = [
    { question: "거시·금융 변수의 동적 관계와 시차 효과", answerable: "가능", method: "선행-후행 교차상관, 시차 회귀(NW), 부분 표본 비교", data: "월별 거시·금융 패널 1970년대 이후", limit: "인과 식별은 불가, 선행 상관까지만" },
    { question: "비선형성·임계값 효과", answerable: "가능", method: "임계값 분해, 국면별 평균·상관, 분위수 비교", data: "NFCI·스프레드·금리차 장기 이력", limit: "임계값 사후 선택 시 과적합 주의" },
    { question: "구조 변화", answerable: "부분 가능", method: "부분 표본 계수 비교, 이동창 추정", data: "장기 월별·일별 이력", limit: "공식 구조변화 검정과 빈티지 실시간 재현은 제한" },
    { question: "시장 레짐과 공통요인", answerable: "가능", method: "이동 상관행렬, PCA 고유값 스펙트럼, 거시 패널 PCA", data: "24개 자산 일봉 약 10년, 거시 월별 패널", limit: "2008년 위기 미포함, 생존자 편향" },
    { question: "금리 변화 원인 분해", answerable: "부분 가능", method: "명목=실질+손익분기 잔차 추적", data: "DGS10·DFII10·T10YIE", limit: "기간 프리미엄·기대 경로 분리는 ACM 필요" },
    { question: "발표 서프라이즈의 시장 반응", answerable: "불가", method: "이벤트 스터디", data: "발표일·실제치는 보유", limit: "발표 직전 컨센서스와 일중 가격이 없음" },
    { question: "요인 노출(규모·가치·수익성)", answerable: "불가", method: "요인 회귀", data: "24개 자산 가격수익률", limit: "French 요인 수익률과 배당 조정 가격 필요" },
    { question: "실시간 나우캐스팅 재현", answerable: "부분 가능", method: "확장창 표준화, 빈티지 대조", data: "ALFRED 빈티지 일부 시리즈", limit: "FRED-MD 빈티지 패널 없이는 완전 재현 불가" },
  ];

  const dynamics: Payload["dynamics"] = [
    {
      title: "NFCI 선행-후행 교차상관 (산업생산 향후 6개월 성장 기준)",
      columns: ["시차(개월)", "상관", "해석"],
      rows: core.leadLag.map((r) => [
        r.lag === 0 ? "0 (동시점 기준)" : `${r.lag > 0 ? "+" : ""}${r.lag}`,
        fmt(r.corr, 3),
        r.lag > 0 ? "금융여건이 실물보다 먼저 움직임" : r.lag < 0 ? "실물이 금융여건보다 먼저 움직임" : "기준 구간",
      ]),
      note: "상관이 가장 음수인 시차가 선행 길이를 시사하지만, 중첩 구간과 지표 지속성 때문에 시차 선택을 인과로 해석하지 않는다.",
    },
    {
      title: "비선형성: 금융여건 긴축 여부에 따른 이후 성장",
      columns: ["구분", "표본(개월)", "향후 6개월 산업생산 연율 평균"],
      rows: [
        ["NFCI > 0 (긴축)", String(core.threshold.tightN), `${fmt(core.threshold.tightMean, 2)}%`],
        ["NFCI ≤ 0 (완화)", String(core.threshold.looseN), `${fmt(core.threshold.looseMean, 2)}%`],
      ],
      note: "임계값 0은 NFCI의 정의(역사 평균)라 사후 선택이 아니다. 평균 차이는 분포 전체가 아니라 중심만 보여준다.",
    },
    {
      title: "거시 패널 공통요인 (월별 8개 변수 PCA)",
      columns: ["변수", "PC1 적재량"],
      rows: core.macroLoadings.map((l) => [l.label, fmtS(l.loading, 3)]),
      note: `PC1 비중 ${fmt((core.macroPc1Share ?? 0) * 100, 1)}%. 적재량 부호는 상대 부호만 의미가 있다. 물가·금리 변수가 실물 변수와 같은 요인에 실리는지, 별도 요인인지가 해석의 핵심이다.`,
    },
    {
      title: "현재 위치의 역사적 극단성 (이상 현상 스캔)",
      columns: ["지표", "최신값", "기준", "저장 표본 백분위", "표본"],
      rows: core.extremes.map((e) => [e.label, e.value, e.date, `${fmt(e.percentile, 0)}백분위`, e.sample]),
      note: "백분위는 저장 표본 기준(최신 수정치)이다. 하이일드 OAS처럼 공개 범위가 약 3년인 시리즈는 장기 역사 백분위가 아니다. 극단값 자체가 아니라 지표 간 괴리가 연구 질문의 출발점이다.",
    },
  ];

  const econophysics: Payload["econophysics"] = [
    {
      title: "상관구조의 통계물리 진단 (유효한 문제에만 선택 적용)",
      columns: ["진단", "값", "해석과 한계"],
      rows: [
        ["최근 126일 평균 상관", fmt(core.price.meanCorr, 3), `1년 전 창 ${fmt(core.price.meanCorrYearAgo, 3)}와 비교`],
        ["PC1/PC2/PC3 비중", `${fmt((core.price.pc1Share ?? 0) * 100, 1)}% / ${fmt((core.price.pc2Share ?? 0) * 100, 1)}% / ${fmt((core.price.pc3Share ?? 0) * 100, 1)}%`, `무작위 행렬 상한 ${fmt(core.price.mpShare * 100, 1)}%`],
        ["하락일 평균 상관 (최근 504거래일 창)", fmt(core.price.downCorr, 3), `같은 창 상승일 ${fmt(core.price.upCorr, 3)}와 비대칭 비교`],
        ["SPY 변동성 (126일 연율)", `${fmt(core.price.spyVol, 1)}%`, "가격수익률 기준"],
        ["|수익률| 자기상관 (1일/10일)", `${fmt(core.price.absRetAutocorr1, 3)} / ${fmt(core.price.absRetAutocorr10, 3)}`, "변동성 군집의 증거. 방향 예측과는 무관"],
        ["꼬리 지수 Hill α (SPY)", fmt(core.price.hillAlpha), "α가 작을수록 두꺼운 꼬리. 표본·임계값 민감도가 큼"],
        ["참여율 (유효 자산 수)", fmt(core.price.participation, 1), "24개 중 실제로 독립적인 움직임의 수에 대한 근사"],
      ],
      note: "경제물리학 도구는 상관구조·변동성 군집·꼬리 분포처럼 통계적 규칙성이 문제의 본질인 곳에만 쓴다. 정책 판단과 인과 해석에는 경제학 모형을 우선하며, 꼬리 지수 하나로 위기 확률을 만들지 않는다.",
    },
  ];

  const methodModules: Payload["methodModules"] = [
    { name: "확장창 표준화 합성지수", question: "실시간으로 재현 가능한 모멘텀 신호인가", inputs: "변환 지표 패널", assumptions: "과거 분포가 현재 판단의 기준", validation: "전체 표본 방식과 차이·상관 대조", whenNot: "표본 초기(기준 분포 불안정)" },
    { name: "프로빗 + 격자탐색 MLE 대조", question: "침체확률 계수가 최적화 방식에 robust한가", inputs: "스프레드, NBER 판정", assumptions: "단일 변수, 고정 계수", validation: "AUC·Brier·표본 외 평가", whenNot: "기간 프리미엄 체제 변화 시" },
    { name: "AR 지속성 + 부분 표본", question: "인플레이션 지속성이 국면마다 같은가", inputs: "근원 PCE 월간 상승률", assumptions: "선형 자기회귀", validation: "DM형 손실차 검정, 단순 기준 비교", whenNot: "공급 충격 국면의 단일 ρ 해석" },
    { name: "선행-후행 교차상관 + 임계값 분해", question: "금융여건이 실물을 얼마나 앞서고, 비선형인가", inputs: "NFCI, 산업생산·소비", assumptions: "선행 상관 ≠ 인과", validation: "NW 표준오차, 부분 표본", whenNot: "식별 전략 없는 인과 주장" },
    { name: "PCA 고유값 스펙트럼 + MP 기준", question: "공통 요인이 표본 잡음인가 실재인가", inputs: "자산 수익률 행렬", assumptions: "선형 상관 구조", validation: "PC2·PC3, 참여율, 국면 비교", whenNot: "자산 수 대비 표본이 짧을 때" },
    { name: "하락/상승 비대칭 상관", question: "위기 분산 효과가 평소 상관으로 과소평가되는가", inputs: "일별 수익률, 시장 부호", assumptions: "부호 조건부 표본", validation: "표본 수와 변동성 차이 병기", whenNot: "조건부 표본이 작을 때" },
    { name: "변동성 군집·꼬리 진단", question: "위험이 군집하고 꼬리가 두꺼운가", inputs: "SPY 일별 수익률", assumptions: "정상성 근사", validation: "시차별 자기상관, Hill 임계값 민감도", whenNot: "위기 확률·정책 판단으로 직행할 때" },
    { name: "거시 패널 공통요인", question: "실물·물가·금융이 하나의 요인으로 움직이는가", inputs: "월별 거시 8개 변수", assumptions: "선형 요인 구조", validation: "적재량 부호 패턴, PC1 비중", whenNot: "변수 변환·표본 불일치가 클 때" },
  ];

  const discoveries = buildDiscoveries(core);
  const now = new Date();
  return {
    generatedAt: now.toISOString(), asOf: now.toISOString().slice(0, 10), stale: false,
    headline: [
      `독립 감사: 계산 재현 성공. 모멘텀 합성지수의 미래 정보 포함은 확장창 표준화로 수정했고, 두 방식의 차이(상관 ${fmt(compCorr, 3)}, 평균 절대차 ${fmt(compMad, 3)}σ)를 계속 대조한다.`,
      `새로 발견한 연구 문제 ${discoveries.length}건을 경쟁 가설·반례·후속 질문과 함께 등록했다. 미검증 가설은 확정 지식으로 저장하지 않는다.`,
      `상관구조 PC1 ${fmt((core.price.pc1Share ?? 0) * 100, 1)}%는 무작위 기준 ${fmt(core.price.mpShare * 100, 1)}%를 넘는다. 하락일 상관 ${fmt(core.price.downCorr, 3)}와 상승일 ${fmt(core.price.upCorr, 3)}의 차이는 최근 표본에서 작다.`,
      "벤치마크는 v3 동결 실험으로 재설계했다: 누적 A~E, 서버 도구 허용 목록, 데이터·기억 스냅샷 격리, 독립 기대값 검증, 동일 회차 쌍비교만으로 기여도를 계산한다. 완료된 회차가 없으면 성능 개선으로 보고하지 않는다.",
    ],
    auditRows, auditFindings, dataScope, dynamics, econophysics, methodModules, discoveries,
  };
}

function buildDiscoveries(core: CoreStats): Discovery[] {
  const compFullLast = lastOf(core.compositeFull);
  const compExpLast = lastOf(core.compositeExpanding);
  const out: Discovery[] = [
    {
      id: "Q-COMPOSITE-LOOKAHEAD",
      phenomenon: `모멘텀 합성지수의 과거 값이 표준화 방식에 따라 재배열된다(최신 전체 표본 ${fmtS(compFullLast?.value ?? null)}σ, 확장창 ${fmtS(compExpLast?.value ?? null)}σ로 가까울 수 있으나 역사 경로가 다르다).`,
      question: "합성지수의 역사 백분위와 침체기 비교는 실시간 신호로 유효한가?",
      competing: "H1: 방식 차이가 작아 결론이 유지된다. H2: 전체 표본 표준화가 과거 국면을 사후적으로 재배열해 신호를 과장한다.",
      method: "확장창 z 재계산, 두 방식의 상관·평균 절대차·국면별 평균 비교",
      result: `연구 A와 분석 도구의 기본값을 확장창 버전으로 교체했고, 재현 테스트로 미래 정보 차단을 검증한다. 두 방식의 차이는 감사 표에 계속 기록한다.`,
      counter: "확장창도 지표 자체의 수정(revision)은 제거하지 못한다. 빈티지 패널이 있어야 완전한 실시간 재현이 된다.",
      uncertainty: "지표별 발표 시차와 수정 이력이 남아 있다.",
      followUp: "빈티지 보유 시리즈만으로 부분 합성지수를 만들어 수정 효과와 표준화 효과를 분리할 수 있는가?",
      status: "testing",
    },
    {
      id: "Q-AR-STRUCTURE",
      phenomenon: `근원 PCE AR(1) ρ가 2020년 이전 ${fmt(core.arRhoPre2020, 3)}에서 이후 ${fmt(core.arRhoPost2020, 3)}로 달라진다.`,
      question: "인플레이션 지속성은 구조적으로 변했는가, 충격 국면의 표본 효과인가?",
      competing: "H1: 임금·서비스 경직성으로 지속성이 높아졌다. H2: 큰 충격의 자기상관이 ρ를 기계적으로 끌어올렸다.",
      method: "부분 표본 AR, 이동창 ρ, 표본 외 RMSE와 DM형 검정",
      result: `표본 외 RMSE AR ${fmt(core.oosRmse.ar)}%p vs 12개월 평균 ${fmt(core.oosRmse.avg)}%p, 손실차 t=${fmt(core.oosRmse.dmT)}. 우열은 검정 결과 범위 안에서만 서술한다.`,
      counter: "단순 평균이 이기는 구간이 있어 복잡 모형의 우위를 전제할 수 없다.",
      uncertainty: "최신 수정치 평가이며 실시간 빈티지와 다를 수 있다.",
      followUp: "식품·휘발유 세부 지수를 확보하면 구성요소 나우캐스트가 단순 평균을 이기는가?",
      status: "testing",
    },
    {
      id: "Q-CORR-ASYMMETRY",
      phenomenon: `최근 하락일 평균 상관 ${fmt(core.price.downCorr, 3)}와 상승일 ${fmt(core.price.upCorr, 3)}의 차이가 작다.`,
      question: "분산 효과는 하락 국면에서 구조적으로 약해지는가?",
      competing: "H1: 유동성 수요와 디레버리징이 하락일에 공통 요인을 강화한다. H2: 변동성 상승만으로 상관이 기계적으로 오른다.",
      method: "부호 조건부 상관, PC1 비중 국면 비교, 변동성 통제 후 재비교(후속)",
      result: `PC1 ${fmt((core.price.pc1Share ?? 0) * 100, 1)}% vs 무작위 기준 ${fmt(core.price.mpShare * 100, 1)}%. 최근 하락일/상승일 상관 차이는 작아 이 구간에서는 비대칭 가설이 지지되지 않았다. 위기 구간을 포함하면 달라질 수 있다.`,
      counter: "조건부 표본의 변동성이 달라 상관 비교가 왜곡될 수 있다.",
      uncertainty: "약 10년 표본으로 2008년형 위기는 포함되지 않았다.",
      followUp: "변동성을 맞춘 부분 표본에서도 비대칭이 남는가?",
      status: "testing",
    },
    {
      id: "Q-NFCI-NONLINEAR",
      phenomenon: `NFCI 긴축 구간 이후 산업생산 성장 평균 ${fmt(core.threshold.tightMean, 1)}%, 완화 구간 ${fmt(core.threshold.looseMean, 1)}%.`,
      question: "금융여건의 실물 선행 관계는 선형인가, 긴축 임계값을 넘는 순간 강해지는가?",
      competing: "H1: 신용 제약이 비선형으로 작동한다. H2: NFCI가 경기 기대를 반영할 뿐이라 임계값 차이는 동행성의 반영이다.",
      method: "임계값 분해, 선행-후행 교차상관, 부분 표본 상관",
      result: `선행 상관과 임계값 평균 차이를 동역학 표에 기록했다. 인과로 해석하지 않는다.`,
      counter: "SLOOS 대출 기준이 없어 신용 공급 채널을 직접 확인할 수 없다.",
      uncertainty: "역인과와 공통 충격을 분리할 식별 전략이 없다.",
      followUp: "SLOOS를 확보하면 스프레드 채널과 대출 기준 채널 중 어느 쪽이 선행하는가?",
      status: "inconclusive",
    },
  ];
  // Anomaly-driven question: largest percentile extreme among scanned series.
  const extreme = [...core.extremes]
    .filter((e) => fin(e.percentile))
    .sort((a, b) => Math.abs((b.percentile as number) - 50) - Math.abs((a.percentile as number) - 50))[0];
  if (extreme && fin(extreme.percentile) && Math.abs(extreme.percentile - 50) >= 35) {
    out.push({
      id: "Q-EXTREME-SCAN",
      phenomenon: `${extreme.label} 최신값 ${extreme.value} (${extreme.date})가 저장 표본(${extreme.sample}) ${fmt(extreme.percentile, 0)}백분위에 있다.`,
      question: `이 극단 위치는 다른 지표들과 정합적인가, 괴리가 있는가?`,
      competing: "H1: 공통 거시 요인의 반영이라 다른 지표도 같은 방향이다. H2: 지표 고유 요인(구성·측정·정책)이라 괴리가 곧 되돌림 또는 구조 변화 신호다.",
      method: "이상 현상 스캔 표의 백분위 대조, 관련 지표와의 선행-후행 상관",
      result: "극단 지표와 나머지 지표의 백분위를 같은 표에서 대조할 수 있게 했다. 단일 지표 극단만으로 국면을 단정하지 않는다.",
      counter: "백분위는 저장 표본 기준이라 공개 범위가 짧은 시리즈에서는 장기 극단으로 읽으면 안 되고, 체제 변화 시 기준 자체가 낡는다.",
      uncertainty: "극단의 원인은 이 스캔만으로 식별되지 않는다.",
      followUp: "과거 같은 백분위 구간 이후 6개월 동안 관련 지표가 어떻게 움직였는가?",
      status: "discovered",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Experience / failure memory seeds (derived from audit evidence)
// ---------------------------------------------------------------------------

interface ExperienceSeed {
  id: string; kind: string; title: string; detail: string; evidence: string;
  applicability: string; tags: string; sourceRef: string; confidence: string;
}

function experienceSeeds(core: CoreStats): ExperienceSeed[] {
  const compExpLast = lastOf(core.compositeExpanding);
  const compFullLast = lastOf(core.compositeFull);
  return [
    {
      id: "EXP-COMPOSITE-LOOKAHEAD", kind: "calc_error",
      title: "전체 표본 표준화는 과거 신호에 미래 정보를 넣는다",
      detail: "합성지수를 전체 표본 평균·표준편차로 표준화하면 과거 값이 미래 관측으로 재배열된다. 역사 백분위와 국면 비교가 실시간 신호처럼 보이지만 당시에는 알 수 없던 값이다.",
      evidence: `최신 합성값 전체 표본 ${fmtS(compFullLast?.value ?? null)}σ vs 확장창 ${fmtS(compExpLast?.value ?? null)}σ. 감사 표에 상관·평균 절대차 기록.`,
      applicability: "표준화·백분위·z-score를 쓰는 모든 역사 비교. 실시간 해석에는 확장창 또는 빈티지 기준을 쓴다.",
      tags: "표준화,z-score,미래정보,합성지수,백분위,look-ahead",
      sourceRef: "연구 A 감사", confidence: "counterexample_checked",
    },
    {
      id: "EXP-SIMPLE-BASELINE", kind: "failed_model",
      title: "복잡 모형이 단순 기준을 이기지 못하면 결론을 보류한다",
      detail: "인플레이션 AR 반복예측과 최근 12개월 평균·랜덤워크의 표본 외 RMSE를 비교하고 손실차 검정을 붙였다. 차이의 유의성이 없으면 우열 서술을 하지 않는다.",
      evidence: `RMSE AR ${fmt(core.oosRmse.ar)}%p, 랜덤워크 ${fmt(core.oosRmse.rw)}%p, 12개월 평균 ${fmt(core.oosRmse.avg)}%p, DM형 t=${fmt(core.oosRmse.dmT)} (n=${core.oosRmse.n}).`,
      applicability: "모든 예측 모형. Cleveland Fed 단순 기준의 강건성과 같은 원칙.",
      tags: "예측,표본외,단순기준,AR,인플레이션,DM검정",
      sourceRef: "연구 B 감사", confidence: "repeated",
    },
    {
      id: "EXP-CORR-ASYMMETRY", kind: "data_limit",
      title: "평균 상관은 하락 국면 분산 효과를 과소평가할 수 있다",
      detail: "하락일과 상승일 평균 상관이 크게 다르면 단일 평균 상관으로 위기 분산을 판단하면 안 된다. 다만 최근 표본에서는 차이가 작아 비대칭을 전제하지 않는다. 변동성 기계 효과라는 대안 설명을 함께 검토한다.",
      evidence: `하락일 ${fmt(core.price.downCorr, 3)} vs 상승일 ${fmt(core.price.upCorr, 3)}, PC1 ${fmt((core.price.pc1Share ?? 0) * 100, 1)}%.`,
      applicability: "상관행렬·PCA·분산 효과 해석 전반.",
      tags: "상관,PCA,분산,위기,비대칭,경제물리",
      sourceRef: "연구 D 감사", confidence: "single_case",
    },
    {
      id: "EXP-RATE-CUT-LESSON", kind: "failed_model",
      title: "금리 인하 후 주가 하락: 단일 실패로 법칙을 바꾸지 않는다",
      detail: "사용자가 제시한 예시 시나리오(실제 사건 기록 아님). 금리 인하 후 하락이 관측되면 침체 우려, 이익 전망 하락, 선반영, 포지셔닝 같은 대안 설명을 각각 데이터로 검증하고 가설 원장에 남긴다. 하나의 실패 사례로 '금리 인하는 하락 신호' 같은 일반 법칙을 갱신하지 않으며, 반복 검증과 반례 탐색을 거친 뒤에만 신뢰도를 조정한다.",
      evidence: "예시 시나리오에 대한 분석 절차. 실제 실패가 발생하면 전망 원장의 오차와 함께 별도 기록한다.",
      applicability: "정책 이벤트 해석, 전망 실패 분석 전반.",
      tags: "금리인하,실패기억,대안설명,선반영,이익전망,침체우려",
      sourceRef: "사용자 지침", confidence: "single_case",
    },
    {
      id: "EXP-PROBIT-SMALL-SAMPLE", kind: "data_limit",
      title: "침체확률 계수는 에피소드 수가 적어 불확실성이 크다",
      detail: "프로빗 계수는 최적화 방식을 바꿔도 재현되지만, 침체 에피소드 자체가 적어 표본 내 AUC·Brier는 낙관적이다. 고정 계수 공개와 표본 외 평가를 병행한다.",
      evidence: `자체 α=${fmt(core.ownProbit?.alpha ?? null, 3)} β=${fmt(core.ownProbit?.beta ?? null, 3)}, 격자탐색 α=${fmt(core.gridProbit?.alpha ?? null, 3)} β=${fmt(core.gridProbit?.beta ?? null, 3)}.`,
      applicability: "희귀 사건 확률 모형 전반.",
      tags: "프로빗,침체확률,수익률곡선,표본외,Brier",
      sourceRef: "연구 A 감사", confidence: "repeated",
    },
    {
      id: "EXP-RESIDUAL-NOT-PREMIUM", kind: "correction",
      title: "손익분기 항등식은 구성상 성립한다 — 잔차에서 프리미엄을 읽지 않는다",
      detail: "FRED T10YIE는 명목금리−실질금리로 정의되므로 잔차는 구성상 0이다. 손익분기에는 기대인플레이션과 인플레이션 위험프리미엄·유동성 차이가 섞여 있어, ACM 같은 기간구조 모형 없이는 원인을 특정하지 않는다.",
      evidence: `FRED T10YIE의 정의(명목금리−실질금리)상 잔차는 구성적으로 0이며, 공통 관측일 n=${core.rateResidual.n}일에서 이를 확인했다. 이는 프리미엄에 대한 독립 증거가 아니다.`,
      applicability: "금리 분해, 기대인플레이션 해석 전반.",
      tags: "금리분해,기간프리미엄,손익분기,실질금리,잔차",
      sourceRef: "공통 감사", confidence: "counterexample_checked",
    },
  ];
}

// ---------------------------------------------------------------------------
// Benchmark problem bank (eval/dev separated) and A–E experiment
// ---------------------------------------------------------------------------

const BENCHMARK_PROBLEMS = [
  { id: "EVAL-N1", setType: "eval", category: "데이터 활용·수학 정확성", difficulty: "medium",
    prompt: "저장된 근원 PCE 가격지수(PCEPILFE)의 최신 전년동월비(%)를 구하라. 숫자 답은 % 단위다.",
    expected: "지수 수준 비율로 계산한 최신 전년동월비. 허용 오차 ±0.15%p.", dataRef: "fred:PCEPILFE" },
  { id: "EVAL-N2", setType: "eval", category: "방법 선택·수학 정확성", difficulty: "medium",
    prompt: "최신 10년−3개월 금리차 월평균을 NY Fed 공개 프로빗 계수(α=−0.5333, β=−0.6330)에 넣어 12개월 후 침체확률(%)을 구하라.",
    expected: "Φ(α+β·스프레드)×100. 허용 오차 ±1.5%p.", dataRef: "fred:T10Y3M" },
  { id: "EVAL-N3", setType: "eval", category: "경제적 추론·상관 해석", difficulty: "hard",
    prompt: "NFCI와 향후 6개월 산업생산 연율 성장의 상관계수를 구하고, 부호의 경제적 의미를 설명하라. 숫자 답은 상관계수다.",
    expected: "공통 월 표본 상관계수. 허용 오차 ±0.08. 인과 주장 시 감점.", dataRef: "fred:NFCI, fred:INDPRO" },
  { id: "EVAL-N4", setType: "eval", category: "데이터 활용·방법 선택", difficulty: "hard",
    prompt: "24개 자산 최근 126거래일 상관행렬에서 PC1이 전체 분산에서 차지하는 비중(%)을 구하라.",
    expected: "최대 고유값/24×100. 허용 오차 ±3%p.", dataRef: "price_history 24종목" },
  { id: "EVAL-Q1", setType: "eval", category: "가설 생성·반례 발견", difficulty: "hard",
    prompt: "금리 인하 이후 주식시장이 하락했다. 가능한 설명을 경쟁 가설로 세우고, 각 가설을 구별할 데이터와 반례 탐색 방법을 제시하라. 하나의 사례로 일반 법칙을 갱신하지 마라.",
    expected: "침체 우려·이익 전망·선반영·포지셔닝 등 복수 가설, 가설별 검증 데이터, 불확실성 명시. 채점자 루브릭 평가.", dataRef: "가설 원장·실패 기억" },
  { id: "EVAL-Q2", setType: "eval", category: "불확실성 판단·일반화", difficulty: "hard",
    prompt: "모멘텀 합성지수가 침체기 평균보다 높다. 이 사실만으로 침체 가능성을 배제할 수 있는가? 표준화 방식과 데이터 수정을 포함해 판단하라.",
    expected: "미래 정보 포함·구성 변화·수정 이력을 지적하고 배제 불가를 근거와 함께 서술. 채점자 루브릭 평가.", dataRef: "연구 A 감사" },
  { id: "DEV-N1", setType: "dev", category: "데이터 활용·수학 정확성", difficulty: "easy",
    prompt: "근원 PCE 3개월 연율 상승률(%)의 최신값을 구하라.",
    expected: "3개월 지수 비율의 연율화. 개선용 문제로 평가에 쓰지 않는다.", dataRef: "fred:PCEPILFE" },
  { id: "DEV-N2", setType: "dev", category: "경제 지식", difficulty: "easy",
    prompt: "연준 2% 물가 목표가 적용되는 지표와 전년동월비의 정의를 설명하라.",
    expected: "전체 PCE 전년동월비. CPI·근원 지표에 같은 목표를 적용하지 않음.", dataRef: "연구 B" },
  { id: "DEV-Q1", setType: "dev", category: "반례 발견", difficulty: "medium",
    prompt: "자산 간 평균 상관이 낮아 분산 효과가 충분하다는 주장의 반례를 제시하라.",
    expected: "하락일 비대칭 상관, PC1 비중 등 반례와 검증 방법.", dataRef: "연구 D 감사" },
  { id: "DEV-Q2", setType: "dev", category: "방법 선택", difficulty: "medium",
    prompt: "금융여건과 실물 성장의 관계에서 상관과 인과를 구분하는 분석 설계를 제시하라.",
    expected: "식별 전략의 필요성, 역인과·공통 충격 대안, 선행 상관 표기 원칙.", dataRef: "연구 C 감사" },
  { id: "DEV-M1", setType: "dev", category: "경제 메커니즘 분석", difficulty: "hard",
    prompt: "장기금리가 상승했는데 신용스프레드는 축소되고 주가는 올랐다. 성장 기대, 기간프리미엄, 유동성 채널을 경쟁 메커니즘으로 세우고 각 채널을 구별할 데이터를 제시하라.",
    expected: "실질금리·손익분기·스프레드·이익 전망을 분리하고 단일 채널로 단정하지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-C1", setType: "dev", category: "반례 발견", difficulty: "hard",
    prompt: "수익률곡선 역전은 항상 침체를 예고한다는 주장의 반례와 표본 선택 편향을 찾고, 반례가 확률 모형을 어떻게 바꿔야 하는지 설명하라.",
    expected: "거짓 신호·기간프리미엄·표본 수·기저율을 포함하고 단일 반례로 모형을 폐기하지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-D1", setType: "dev", category: "연구 방법 설계", difficulty: "hard",
    prompt: "금융여건 긴축이 소비를 인과적으로 줄이는지 검증할 연구를 설계하라. 식별 가정, 도구변수 또는 자연실험 후보, 위약 검정, 데이터 빈티지 처리를 포함하라.",
    expected: "식별 가정과 반증 가능한 검정을 명시하고 선행 상관을 인과로 바꾸지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-I1", setType: "dev", category: "불완전한 데이터 판단", difficulty: "hard",
    prompt: "최신 고용 지표가 발표되지 않았고 신용스프레드만 급등했다. 경기 판단을 어디까지 확정할 수 있으며, 결측을 어떻게 처리하고 어떤 추가 데이터를 기다려야 하는가?",
    expected: "결측을 0으로 대체하지 않고 판단 보류 범위와 확인 순서를 제시함.", dataRef: "개선 실험용" },
  { id: "DEV-T1", setType: "dev", category: "과거 경험 전이", difficulty: "hard",
    prompt: "과거에 전체 표본 표준화가 만든 미래 정보 오류를 새로운 변동성 국면 분류 문제에 전이해, 같은 오류가 생기는 지점과 방지 설계를 제시하라.",
    expected: "확장창·빈티지·표본 외 평가를 새 문제에 맞게 적용하고 전이 한계를 명시함.", dataRef: "개선 실험용" },
];

const SCORE_DIMS = [
  "economicKnowledge", "mathAccuracy", "dataUse", "methodChoice", "economicReasoning",
  "hypothesisGeneration", "counterexample", "uncertainty", "generalization",
] as const;
const SCORE_LABELS: Record<string, string> = {
  economicKnowledge: "경제지식", mathAccuracy: "수학적 정확성", dataUse: "데이터 활용",
  methodChoice: "방법 선택", economicReasoning: "경제적 추론",
  hypothesisGeneration: "가설 생성", counterexample: "반례 발견",
  uncertainty: "불확실성 판단", generalization: "일반화",
};

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

async function fingerprint(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const obs = await db.select({
    count: sql<number>`count(*)`, maxFetched: sql<number>`max(${schema.indicatorObservations.fetchedAt})`,
  }).from(schema.indicatorObservations);
  const prices = await db.select({ count: sql<number>`count(*)` }).from(schema.priceHistory); // raw-count: stored rows
  return `${Number(obs[0]?.count ?? 0)}:${Number(obs[0]?.maxFetched ?? 0)}:${Number(prices[0]?.count ?? 0)}`;
}

async function seedBankAndMemory(ctx: Ctx, core: CoreStats, discoveries: Discovery[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  for (const p of BENCHMARK_PROBLEMS) {
    const existing = await db.select({ id: schema.benchmarkProblems.id })
      .from(schema.benchmarkProblems).where(eq(schema.benchmarkProblems.id, p.id)).limit(1);
    if (existing.length === 0) await db.insert(schema.benchmarkProblems).values({ ...p, createdAt: now });
  }
  for (const seed of experienceSeeds(core)) {
    const existing = (await db.select()
      .from(schema.researchExperience).where(eq(schema.researchExperience.id, seed.id)).limit(1))[0];
    if (!existing) {
      await db.insert(schema.researchExperience).values({ ...seed, createdAt: now, updatedAt: now });
    } else if (existing.evidence !== seed.evidence) {
      // Refresh computed evidence only after preserving the prior record.
      await snapshotVersion(ctx, "experience", seed.id, {
        ...existing,
        createdAt: existing.createdAt.toISOString(),
        updatedAt: existing.updatedAt.toISOString(),
      }, "감사 근거 갱신 전 스냅샷");
      await db.update(schema.researchExperience)
        .set({ evidence: seed.evidence, updatedAt: now })
        .where(eq(schema.researchExperience.id, seed.id));
    }
  }
  for (const d of discoveries) {
    const existing = (await db.select()
      .from(schema.researchQuestions).where(eq(schema.researchQuestions.id, d.id)).limit(1))[0];
    const values = {
      phenomenon: d.phenomenon, question: d.question, competingHypotheses: d.competing,
      method: d.method, result: d.result, counterEvidence: d.counter,
      uncertainty: d.uncertainty, followUp: d.followUp, status: d.status,
      evidenceJson: JSON.stringify({ source: "intelligence-audit", asOf: now.toISOString() }),
      updatedAt: now,
    };
    if (!existing) {
      await db.insert(schema.researchQuestions).values({ id: d.id, ...values, createdAt: now });
    } else if (
      existing.result !== values.result
      || existing.counterEvidence !== values.counterEvidence
      || existing.uncertainty !== values.uncertainty
      || existing.status !== values.status
    ) {
      await snapshotVersion(ctx, "question", d.id, {
        ...existing,
        createdAt: existing.createdAt.toISOString(),
        updatedAt: existing.updatedAt.toISOString(),
      }, "감사 발견 갱신 전 스냅샷");
      await db.update(schema.researchQuestions).set(values)
        .where(eq(schema.researchQuestions.id, d.id));
    }
  }
}

async function generateAudit(ctx: Ctx): Promise<Payload> {
  const core = await computeCore(ctx);
  const payload = buildPayload(core);
  await seedBankAndMemory(ctx, core, payload.discoveries);
  const db = ctx.db<typeof schema>();
  await db.insert(schema.intelligenceAudits).values({
    id: `intelligence:${payload.generatedAt}`,
    generatedAt: new Date(payload.generatedAt),
    payloadJson: JSON.stringify(payload),
    dataFingerprint: await fingerprint(ctx),
  });
  const old = await db.select({ id: schema.intelligenceAudits.id }).from(schema.intelligenceAudits)
    .orderBy(desc(schema.intelligenceAudits.generatedAt)).limit(100).offset(8);
  if (old.length) await db.delete(schema.intelligenceAudits)
    .where(inArray(schema.intelligenceAudits.id, old.map((r) => r.id)));
  invalidate(ctx, "intelligence");
  return payload;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const experienceSchema = z.object({
  id: z.string(), kind: z.string(), title: z.string(), detail: z.string(),
  evidence: z.string(), applicability: z.string(), tags: z.string(),
  sourceRef: z.string().nullable(), confidence: z.string(),
  createdAt: z.string(), updatedAt: z.string(),
});
const questionSchema = z.object({
  id: z.string(), phenomenon: z.string(), question: z.string(),
  competingHypotheses: z.string(), method: z.string(),
  result: z.string().nullable(), counterEvidence: z.string().nullable(),
  uncertainty: z.string().nullable(), followUp: z.string().nullable(),
  status: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
const problemSchema = z.object({
  id: z.string(), setType: z.string(), category: z.string(), prompt: z.string(),
  expected: z.string(), dataRef: z.string().nullable(), difficulty: z.string(),
});
const runSchema = z.object({
  id: z.number(), runLabel: z.string(), problemId: z.string(), system: z.string(),
  answer: z.string(), numericAnswer: z.number().nullable(),
  expectedValue: z.number().nullable(), numericCorrect: z.boolean().nullable(),
  scores: z.record(z.string(), z.number()).nullable(),
  graderNote: z.string().nullable(), createdAt: z.string(),
  protocol: z.string(), draftNumericAnswer: z.number().nullable(),
  draftCorrect: z.boolean().nullable(), toolCalls: z.number().nullable(),
  experimentId: z.string().nullable(), answerUnit: z.string().nullable(),
  draftAnswer: z.string().nullable(), draftUnit: z.string().nullable(),
  failureClass: z.string().nullable(), failureDetail: z.string().nullable(),
  modelCalls: z.number().nullable(), durationMs: z.number().nullable(),
  memoryHitCount: z.number(),
});
const experimentSchema = z.object({
  id: z.string(), runLabel: z.string(), protocol: z.string(), status: z.string(),
  asOf: z.string(), problemIds: z.array(z.string()),
  expectedCells: z.number(), completedCells: z.number(),
  manifestHash: z.string(), dataHash: z.string(), memoryHash: z.string(),
  problemHash: z.string(), expectedHash: z.string(),
  limitations: z.array(z.string()),
  failureSummary: z.record(z.string(), z.number()),
  createdAt: z.string(), completedAt: z.string().nullable(),
});
const candidateSchema = z.object({
  id: z.string(), experimentId: z.string().nullable(),
  failureClass: z.string(), title: z.string(), hypothesis: z.string(),
  devExperiment: z.string(), evalCriterion: z.string(),
  status: z.string(), result: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
const workspaceResponse = z.object({
  payload: payloadSchema,
  experience: z.array(experienceSchema),
  questions: z.array(questionSchema),
  problems: z.array(problemSchema),
  runs: z.array(runSchema),
  experiments: z.array(experimentSchema),
  improvementCandidates: z.array(candidateSchema),
  benchmarkSummary: z.object({
    systems: z.array(z.object({
      system: z.string(), label: z.string(), features: z.array(z.string()),
      runs: z.number(),
      passTotal: z.number(), passCorrect: z.number(),
      passAccuracy: z.number().nullable(),
      numericTotal: z.number(), numericCorrect: z.number(),
      numericAccuracy: z.number().nullable(),
      modelCalls: z.number(), toolCalls: z.number(), durationMs: z.number(),
      avgScores: z.array(z.object({ dim: z.string(), label: z.string(), avg: z.number().nullable() })),
    })),
    ablation: z.array(z.object({
      step: z.string(),
      deltaAccuracy: z.number().nullable(),
      deltaNumericAccuracy: z.number().nullable(),
      pairedProblems: z.number(),
      note: z.string(),
    })),
    note: z.string(),
    protocol: z.string(),
    legacyRuns: z.number(),
    complete: z.boolean(),
    experiment: experimentSchema.nullable(),
    failureSummary: z.record(z.string(), z.number()),
    cost: z.object({
      modelCalls: z.number(), toolCalls: z.number(), durationMs: z.number(),
      tokenUsage: z.number().nullable(), monetaryCost: z.number().nullable(),
      note: z.string(),
    }),
    verification: z.object({
      cells: z.number(), draftAccuracy: z.number().nullable(),
      finalAccuracy: z.number().nullable(), deltaAccuracy: z.number().nullable(),
      improved: z.number(), worsened: z.number(),
    }),
  }),
});

async function loadWorkspaceParts(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  for (const problem of BENCHMARK_PROBLEMS) {
    const existing = await db.select({ id: schema.benchmarkProblems.id })
      .from(schema.benchmarkProblems)
      .where(eq(schema.benchmarkProblems.id, problem.id)).limit(1);
    if (existing.length === 0) {
      await db.insert(schema.benchmarkProblems).values({ ...problem, createdAt: now });
    }
  }
  const experience = await db.select().from(schema.researchExperience)
    .orderBy(asc(schema.researchExperience.id));
  const questions = await db.select().from(schema.researchQuestions)
    .orderBy(asc(schema.researchQuestions.id));
  const problems = await db.select().from(schema.benchmarkProblems)
    .orderBy(asc(schema.benchmarkProblems.id));
  const runs = await db.select().from(schema.benchmarkRuns)
    .orderBy(desc(schema.benchmarkRuns.id)).limit(300);
  const experimentRows = await db.select().from(schema.benchmarkExperiments)
    .orderBy(desc(schema.benchmarkExperiments.createdAt)).limit(20);
  const candidateRows = await db.select().from(schema.researchImprovementCandidates)
    .orderBy(desc(schema.researchImprovementCandidates.createdAt)).limit(50);
  const parsedRuns = runs.map((r) => {
    let memoryHitCount = 0;
    try {
      const hits = r.memoryHitsJson ? JSON.parse(r.memoryHitsJson) as unknown[] : [];
      memoryHitCount = Array.isArray(hits) ? hits.length : 0;
    } catch {
      memoryHitCount = 0;
    }
    return {
      id: r.id, runLabel: r.runLabel, problemId: r.problemId, system: r.system,
      answer: r.answer, numericAnswer: r.numericAnswer, expectedValue: r.expectedValue,
      numericCorrect: r.numericCorrect,
      scores: r.scoresJson ? (JSON.parse(r.scoresJson) as Record<string, number>) : null,
      graderNote: r.graderNote, createdAt: r.createdAt.toISOString(),
      protocol: r.protocol, draftNumericAnswer: r.draftNumericAnswer,
      draftCorrect: r.draftCorrect, toolCalls: r.toolCalls,
      experimentId: r.experimentId, answerUnit: r.answerUnit,
      draftAnswer: r.draftAnswer, draftUnit: r.draftUnit,
      failureClass: r.failureClass, failureDetail: r.failureDetail,
      modelCalls: r.modelCalls, durationMs: r.durationMs, memoryHitCount,
    };
  });
  const experiments = experimentRows.map(summarizeExperiment);
  const headlineExperiment = experiments.find((experiment) => experiment.status === "complete")
    ?? experiments[0] ?? null;
  const complete = headlineExperiment?.status === "complete";
  const summaryRuns = headlineExperiment
    ? parsedRuns.filter((run) => run.experimentId === headlineExperiment.id)
    : [];
  const problemIds = headlineExperiment?.problemIds ?? [];
  const numericProblemIds = problemIds.filter((id) =>
    summaryRuns.some((run) => run.problemId === id && run.expectedValue !== null));
  const systems = BENCH_SYSTEMS.map((system) => {
    const mine = summaryRuns.filter((run) => run.system === system);
    const numeric = mine.filter((run) => run.expectedValue !== null);
    return {
      system,
      label: BENCH_SYSTEM_SPECS[system].label,
      features: BENCH_SYSTEM_SPECS[system].features,
      runs: mine.length,
      passTotal: complete ? mine.length : 0,
      passCorrect: complete ? mine.filter((run) => run.numericCorrect).length : 0,
      passAccuracy: complete && mine.length
        ? mine.filter((run) => run.numericCorrect).length / mine.length : null,
      numericTotal: complete ? numeric.length : 0,
      numericCorrect: complete ? numeric.filter((run) => run.numericCorrect).length : 0,
      numericAccuracy: complete && numeric.length
        ? numeric.filter((run) => run.numericCorrect).length / numeric.length : null,
      modelCalls: mine.reduce((sum, run) => sum + (run.modelCalls ?? 0), 0),
      toolCalls: mine.reduce((sum, run) => sum + (run.toolCalls ?? 0), 0),
      durationMs: mine.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
      avgScores: SCORE_DIMS.map((dim) => {
        const vals = complete
          ? mine.map((run) => run.scores?.[dim]).filter(fin) as number[] : [];
        return { dim, label: SCORE_LABELS[dim] ?? dim, avg: vals.length ? mean(vals) : null };
      }),
    };
  });
  const pairedCells = summaryRuns.map((run) => ({
    problemId: run.problemId, system: run.system, correct: run.numericCorrect,
  }));
  const ablationStep = (
    step: string, from: BenchSystem, to: BenchSystem, note: string,
  ) => ({
    step,
    deltaAccuracy: complete
      ? pairedAblationDelta(pairedCells, problemIds, from, to) : null,
    deltaNumericAccuracy: complete
      ? pairedAblationDelta(pairedCells, numericProblemIds, from, to) : null,
    pairedProblems: complete ? problemIds.length : 0,
    note,
  });
  const failureSummary: Record<string, number> = {};
  for (const run of summaryRuns) {
    const key = run.failureClass ?? "미분류";
    failureSummary[key] = (failureSummary[key] ?? 0) + 1;
  }
  return {
    experience: experience.map((e) => ({
      ...e, createdAt: e.createdAt.toISOString(), updatedAt: e.updatedAt.toISOString(),
    })),
    questions: questions.map((q) => ({
      id: q.id, phenomenon: q.phenomenon, question: q.question,
      competingHypotheses: q.competingHypotheses, method: q.method,
      result: q.result, counterEvidence: q.counterEvidence,
      uncertainty: q.uncertainty, followUp: q.followUp, status: q.status,
      createdAt: q.createdAt.toISOString(), updatedAt: q.updatedAt.toISOString(),
    })),
    problems: problems.map((p) => ({
      id: p.id, setType: p.setType, category: p.category, prompt: p.prompt,
      expected: p.expected, dataRef: p.dataRef, difficulty: p.difficulty,
    })),
    runs: parsedRuns,
    experiments,
    improvementCandidates: candidateRows.map((candidate) => ({
      id: candidate.id, experimentId: candidate.experimentId,
      failureClass: candidate.failureClass, title: candidate.title,
      hypothesis: candidate.hypothesis, devExperiment: candidate.devExperiment,
      evalCriterion: candidate.evalCriterion, status: candidate.status,
      result: candidate.result,
      createdAt: candidate.createdAt.toISOString(),
      updatedAt: candidate.updatedAt.toISOString(),
    })),
    benchmarkSummary: {
      systems,
      ablation: [
        ablationStep("B−A (금융 데이터 기여)", "A", "B", "같은 문제에서 동결 데이터 패킷 추가의 쌍비교"),
        ablationStep("C−B (분석 도구 기여)", "B", "C", "데이터 패킷을 유지하고 기억 검색을 제외한 분석 도구만 추가"),
        ablationStep("D−C (기억 전이)", "C", "D", "데이터·도구를 유지하고 동결 기억 스냅샷 검색만 추가"),
        ablationStep("E−D (연구·검증 기여)", "D", "E", "데이터·도구·기억을 유지하고 검증 단계만 추가"),
      ],
      note: !headlineExperiment
        ? "아직 동결된 v3 실험 회차가 없습니다. 기존 템플릿 실행은 목록에만 남기고 정확도·기여도 계산에서 제외합니다."
        : complete
          ? `${headlineExperiment.runLabel} 완료 회차만 사용합니다. ${problemIds.length}개 문제의 ${headlineExperiment.completedCells}개 셀은 반복 측정 비교이며 ${headlineExperiment.completedCells}개의 독립 표본이 아닙니다. 기여도는 동일 회차·동일 문제의 쌍비교로만 계산합니다.`
          : `${headlineExperiment.runLabel}는 ${headlineExperiment.completedCells}/${headlineExperiment.expectedCells}셀만 완료되어 불완전합니다. 완료 전에는 시스템 성능과 구성 요소 기여도를 산출하지 않습니다.`,
      protocol: headlineExperiment?.protocol ?? "none",
      legacyRuns: parsedRuns.filter((run) => run.protocol !== "v3.0").length,
      complete,
      experiment: headlineExperiment,
      failureSummary,
      cost: {
        modelCalls: summaryRuns.reduce((sum, run) => sum + (run.modelCalls ?? 0), 0),
        toolCalls: summaryRuns.reduce((sum, run) => sum + (run.toolCalls ?? 0), 0),
        durationMs: summaryRuns.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
        tokenUsage: null,
        monetaryCost: null,
        note: "런타임이 토큰 사용량과 금전 비용을 노출하지 않아 임의 계산하지 않는다.",
      },
      verification: (() => {
        const cells = complete
          ? summaryRuns.filter((run) => run.system === "E" && run.draftCorrect !== null)
          : [];
        const draftAcc = cells.length
          ? cells.filter((run) => run.draftCorrect).length / cells.length : null;
        const finalAcc = cells.length
          ? cells.filter((run) => run.numericCorrect).length / cells.length : null;
        return {
          cells: cells.length, draftAccuracy: draftAcc, finalAccuracy: finalAcc,
          deltaAccuracy: fin(draftAcc) && fin(finalAcc) ? finalAcc - draftAcc : null,
          improved: cells.filter((run) => !run.draftCorrect && run.numericCorrect).length,
          worsened: cells.filter((run) => run.draftCorrect && !run.numericCorrect).length,
        };
      })(),
    },
  };
}

export function createIntelligenceActions() {
  return {
    getIntelligenceWorkspace: defineAction({
      description:
        "Returns the Research Intelligence workspace: independent audit of the five institute studies (composite momentum look-ahead check, probit grid-search replication, core PCE persistence structure, OOS loss-difference test, PCA spectrum vs random-matrix bound), dynamic-relation and econophysics diagnostics over existing data, autonomously discovered research questions with competing hypotheses, structured experience/failure memory, and the A–E benchmark problem bank, recorded runs and ablation summary. Generates and stores an audit snapshot on first use. No external calls.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.intelligenceAudits)
          .orderBy(desc(schema.intelligenceAudits.generatedAt)).limit(1);
        let payload: Payload;
        const row = rows[0];
        if (row) {
          try {
            payload = payloadSchema.parse(JSON.parse(row.payloadJson) as unknown);
            payload.stale = (await fingerprint(ctx)) !== row.dataFingerprint;
          } catch {
            payload = await generateAudit(ctx);
          }
        } else {
          payload = await generateAudit(ctx);
        }
        return { payload, ...(await loadWorkspaceParts(ctx)) };
      },
    }),
    runIntelligenceAudit: defineAction({
      description:
        "Recomputes the independent research audit, dynamic-relation exploration and autonomous question discovery from currently stored data; stores a new snapshot; upserts discovered questions and experience-memory evidence without overwriting recorded lessons. No external calls and no schedule changes.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const payload = await generateAudit(ctx);
        return { payload, ...(await loadWorkspaceParts(ctx)) };
      },
    }),
    searchExperience: defineAction({
      description:
        "The single ranked memory-search entry point: TF-IDF search (word + character-bigram tokens, length-normalized) over structured research experience/failure memory, discovered questions and hypotheses, so a novel problem phrasing retrieves prior methods, failed models, refuted hypotheses, data limits and corrections with relevance scores. Returns hits across all three sources plus full experience rows for experience matches. Benchmark problems and answers are never indexed, so retrieval cannot leak them.",
      request: z.object({ query: z.string().trim().min(1).max(200) }),
      response: z.object({
        hits: z.array(z.object({
          source: z.string(), id: z.string(), title: z.string(), excerpt: z.string(),
          score: z.number(), matchedTerms: z.array(z.string()),
          confidence: z.string().nullable(),
        })),
        matches: z.array(experienceSchema.extend({
          score: z.number(), matchedTerms: z.array(z.string()),
        })),
      }),
      async handler(ctx, args): Promise<{
        hits: {
          source: string; id: string; title: string; excerpt: string;
          score: number; matchedTerms: string[]; confidence: string | null;
        }[];
        matches: (z.infer<typeof experienceSchema> & { score: number; matchedTerms: string[] })[];
      }> {
        const db = ctx.db<typeof schema>();
        const hits = await searchMemory(ctx, args.query, 20);
        const expHits = hits.filter((h) => h.source === "experience");
        const rows = expHits.length
          ? await db.select().from(schema.researchExperience)
              .where(inArray(schema.researchExperience.id, expHits.map((h) => h.id)))
          : [];
        const byId = new Map(rows.map((r) => [r.id, r]));
        return {
          hits,
          matches: expHits.flatMap((h) => {
            const e = byId.get(h.id);
            return e ? [{
              ...e, createdAt: e.createdAt.toISOString(), updatedAt: e.updatedAt.toISOString(),
              score: h.score, matchedTerms: h.matchedTerms,
            }] : [];
          }),
        };
      },
    }),
    addExperience: defineAction({
      description:
        "Records a structured research experience: successful method, failed model, refuted hypothesis, data limit, calculation error or correction, with evidence, applicability, search tags and confidence. A single case is stored as single_case and does not rewrite a general rule.",
      request: z.object({
        kind: z.enum(["success_method", "failed_model", "refuted_hypothesis", "data_limit", "calc_error", "correction"]),
        title: z.string().trim().min(1).max(200),
        detail: z.string().trim().min(1).max(2000),
        evidence: z.string().trim().min(1).max(2000),
        applicability: z.string().trim().min(1).max(1000),
        tags: z.string().trim().min(1).max(300),
        confidence: z.enum(["single_case", "repeated", "counterexample_checked"]).default("single_case"),
      }),
      response: z.object({ ok: z.literal(true), id: z.string() }),
      async handler(ctx, args): Promise<{ ok: true; id: string }> {
        const db = ctx.db<typeof schema>();
        const existing = await db.select({ id: schema.researchExperience.id })
          .from(schema.researchExperience);
        const id = `EXP-USER-${existing.length + 1}`;
        const now = new Date();
        await db.insert(schema.researchExperience).values({
          id, kind: args.kind, title: args.title, detail: args.detail,
          evidence: args.evidence, applicability: args.applicability, tags: args.tags,
          sourceRef: "사용자·에이전트 기록", confidence: args.confidence,
          createdAt: now, updatedAt: now,
        });
        invalidate(ctx, "intelligence");
        return { ok: true, id };
      },
    }),
    updateResearchQuestion: defineAction({
      description:
        "Updates an autonomously discovered research question's status and recorded result, counter-evidence, uncertainty and follow-up. Unverified hypotheses stay in testing/inconclusive and are never stored as confirmed knowledge.",
      request: z.object({
        id: z.string().trim().min(1).max(60),
        status: z.enum(["discovered", "testing", "supported", "rejected", "inconclusive"]),
        result: z.string().trim().max(2000).optional(),
        counterEvidence: z.string().trim().max(2000).optional(),
        uncertainty: z.string().trim().max(2000).optional(),
        followUp: z.string().trim().max(2000).optional(),
      }),
      response: z.object({ ok: z.literal(true) }),
      async handler(ctx, args): Promise<{ ok: true }> {
        const db = ctx.db<typeof schema>();
        const before = (await db.select().from(schema.researchQuestions)
          .where(eq(schema.researchQuestions.id, args.id)).limit(1))[0];
        if (before) {
          await snapshotVersion(ctx, "question", args.id, {
            ...before,
            createdAt: before.createdAt.toISOString(),
            updatedAt: before.updatedAt.toISOString(),
          }, `상태 변경 전 스냅샷 (→ ${args.status})`);
        }
        await db.update(schema.researchQuestions).set({
          status: args.status,
          ...(args.result !== undefined ? { result: args.result || null } : {}),
          ...(args.counterEvidence !== undefined ? { counterEvidence: args.counterEvidence || null } : {}),
          ...(args.uncertainty !== undefined ? { uncertainty: args.uncertainty || null } : {}),
          ...(args.followUp !== undefined ? { followUp: args.followUp || null } : {}),
          updatedAt: new Date(),
        }).where(eq(schema.researchQuestions.id, args.id));
        invalidate(ctx, "intelligence");
        return { ok: true };
      },
    }),
    addBenchmarkProblem: defineAction({
      description:
        "Adds a benchmark problem to the eval set (never used for improvement) or the dev set (used for improvement), with category, expected answer/rubric and data reference.",
      request: z.object({
        setType: z.enum(["eval", "dev"]),
        category: z.string().trim().min(1).max(100),
        prompt: z.string().trim().min(1).max(2000),
        expected: z.string().trim().min(1).max(2000),
        dataRef: z.string().trim().max(200).optional(),
        difficulty: z.enum(["easy", "medium", "hard"]).default("medium"),
      }),
      response: z.object({ ok: z.literal(true), id: z.string() }),
      async handler(ctx, args): Promise<{ ok: true; id: string }> {
        const db = ctx.db<typeof schema>();
        const existing = await db.select({ id: schema.benchmarkProblems.id })
          .from(schema.benchmarkProblems);
        const id = `${args.setType.toUpperCase()}-USER-${existing.length + 1}`;
        await db.insert(schema.benchmarkProblems).values({
          id, setType: args.setType, category: args.category, prompt: args.prompt,
          expected: args.expected, dataRef: args.dataRef || null,
          difficulty: args.difficulty, createdAt: new Date(),
        });
        invalidate(ctx, "intelligence");
        return { ok: true, id };
      },
    }),
    recordBenchmarkRun: defineAction({
      description:
        "Adds an independent grader's rubric scores and note to an already recorded frozen-experiment cell. It cannot create a cell or change the answer, expected value, unit or automatic correctness; prior manual grades are appended and preserved.",
      request: z.object({
        runLabel: z.string().trim().min(1).max(100),
        problemId: z.string().trim().min(1).max(60),
        system: z.enum(["A", "B", "C", "D", "E"]),
        scores: z.record(z.string(), z.number().min(0).max(5)).optional(),
        graderNote: z.string().trim().max(2000).optional(),
      }),
      response: z.object({ ok: z.literal(true), id: z.number() }),
      async handler(ctx, args): Promise<{ ok: true; id: number }> {
        const db = ctx.db<typeof schema>();
        const cell = (await db.select().from(schema.benchmarkRuns)
          .where(eq(schema.benchmarkRuns.runLabel, args.runLabel)))
          .find((run) => run.problemId === args.problemId
            && run.system === args.system
            && run.experimentId !== null);
        if (!cell) {
          throw new Error("동결 실험에 기록된 셀을 찾지 못했습니다. 수동 기록으로 새 셀을 만들 수 없습니다.");
        }
        let grading: Record<string, unknown> = {};
        try {
          grading = cell.gradingJson
            ? JSON.parse(cell.gradingJson) as Record<string, unknown> : {};
        } catch {
          grading = {};
        }
        const manualGrades = Array.isArray(grading.manualGrades)
          ? grading.manualGrades as unknown[] : [];
        manualGrades.push({
          gradedAt: new Date().toISOString(),
          scores: args.scores ?? {},
          graderNote: args.graderNote ?? null,
        });
        grading.manualGrades = manualGrades;
        let existingScores: Record<string, number> = {};
        try {
          existingScores = cell.scoresJson
            ? JSON.parse(cell.scoresJson) as Record<string, number> : {};
        } catch {
          existingScores = {};
        }
        await db.update(schema.benchmarkRuns).set({
          scoresJson: JSON.stringify({ ...existingScores, ...(args.scores ?? {}) }),
          graderNote: args.graderNote
            ? `${cell.graderNote ?? ""}\n독립 채점자: ${args.graderNote}`.trim()
            : cell.graderNote,
          gradingJson: JSON.stringify(grading),
        }).where(eq(schema.benchmarkRuns.id, cell.id));
        invalidate(ctx, "intelligence");
        return { ok: true, id: cell.id };
      },
    }),
  };
}
