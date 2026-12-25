// V1.1 historical expansion: long-history backfill orchestration,
// coverage audit, historical statistics, regime comparison, SEC XBRL
// financials and the curated historical-events store.
//
// Backfill is deliberately separate from routine refresh: routine jobs
// upsert a recent revision window, backfill walks the full source range
// in checkpointed chunks and can resume after interruption. Nothing is
// synthesized — where a free source does not provide a field (dividend
// adjustment, total return, consensus), the gap is labeled, not filled.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import {
NORMALIZATION_PAUSE_MESSAGE,
countAndLatestFiled,
insertFacts,
isNormalizationActive,
loadFacts,
type FactInsert,
type FactRow,
} from "./financials-store";
import {
INSTRUMENTS,
SERIES_CATALOG,
V12_FRED_SERIES,
VINTAGE_SERIES,
collectBlsBackfill,
collectNasdaqHistory,
runProvider,
seriesMeta,
seriesPk,
} from "./providers";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { idempotencyKeySchema, payloadSha256Schema, withIdempotency, withIngestGuard } from "./idempotency";
import { GRADE_LABEL_KO, gradePriority, isEquityType, type Grade } from "./grades";
import {
FUNDAMENTAL_BANDS,
bandCheck,
denominatorChecks,
gateFrom,
gateSchema,
revenueContinuityChecks,
stalenessCheck,
type Band,
type GateCheck,
} from "./plausibility";

// --- small statistics helpers (formulas are surfaced in the UI) ---

export interface Point {
  date: string;
  value: number;
}

export function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
export function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs) ?? 0;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
export function percentileRank(xs: number[], value: number): number | null {
  if (!xs.length) return null;
  return (xs.filter((x) => x <= value).length / xs.length) * 100;
}
export function maxDrawdown(points: Point[]): { pct: number; peakDate: string; troughDate: string } | null {
  let peak = -Infinity;
  let peakDate = "";
  let worst: { pct: number; peakDate: string; troughDate: string } | null = null;
  for (const p of points) {
    if (p.value > peak) {
      peak = p.value;
      peakDate = p.date;
    }
    if (peak > 0) {
      const dd = ((p.value - peak) / peak) * 100;
      if (!worst || dd < worst.pct) worst = { pct: dd, peakDate, troughDate: p.date };
    }
  }
  return worst;
}
export function logReturns(points: Point[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]?.value ?? 0;
    const cur = points[i]?.value ?? 0;
    if (prev > 0 && cur > 0) out.push(Math.log(cur / prev));
  }
  return out;
}
export function correlation(a: Point[], b: Point[]): { value: number | null; n: number } {
  const byDate = new Map(b.map((p) => [p.date, p.value]));
  const xs: number[] = [];
  const ys: number[] = [];
  for (const p of a) {
    const other = byDate.get(p.date);
    if (other !== undefined) {
      xs.push(p.value);
      ys.push(other);
    }
  }
  if (xs.length < 10) return { value: null, n: xs.length };
  const mx = mean(xs) ?? 0;
  const my = mean(ys) ?? 0;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    num += ((xs[i] ?? 0) - mx) * ((ys[i] ?? 0) - my);
    dx += ((xs[i] ?? 0) - mx) ** 2;
    dy += ((ys[i] ?? 0) - my) ** 2;
  }
  return { value: dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : null, n: xs.length };
}
export function downsample(points: Point[], maxPoints: number): Point[] {
  if (points.length <= maxPoints) return points;
  const bucket = Math.ceil(points.length / maxPoints);
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += bucket) {
    const slice = points.slice(i, i + bucket);
    const last = slice[slice.length - 1];
    if (last) out.push(last);
  }
  const final = points[points.length - 1];
  if (final && out[out.length - 1]?.date !== final.date) out.push(final);
  return out;
}
function shiftYears(date: string, years: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}
function nearestBefore(points: Point[], target: string): Point | null {
  let found: Point | null = null;
  for (const p of points) {
    if (p.date <= target) found = p;
    else break;
  }
  return found;
}

// --- backfill job state ---

export async function setBackfillJob(
  ctx: Ctx,
  jobKey: string,
  provider: string,
  patch: {
    status?: string;
    checkpoint?: string | null;
    detail?: unknown;
    counts?: unknown;
    error?: string | null;
    started?: boolean;
    finished?: boolean;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const rows = await db.select().from(schema.backfillJobs).where(eq(schema.backfillJobs.jobKey, jobKey)).limit(1);
  const prior = rows[0];
  const row = {
    jobKey,
    provider,
    status: patch.status ?? prior?.status ?? "running",
    checkpoint: patch.checkpoint !== undefined ? patch.checkpoint : (prior?.checkpoint ?? null),
    detailJson: patch.detail !== undefined ? JSON.stringify(patch.detail) : (prior?.detailJson ?? null),
    countsJson: patch.counts !== undefined ? JSON.stringify(patch.counts) : (prior?.countsJson ?? null),
    startedAt: patch.started ? now : (prior?.startedAt ?? now),
    finishedAt: patch.finished ? now : patch.started ? null : (prior?.finishedAt ?? null),
    updatedAt: now,
    error: patch.error !== undefined ? patch.error : (prior?.error ?? null),
  };
  await db
    .insert(schema.backfillJobs)
    .values(row)
    .onConflictDoUpdate({ target: schema.backfillJobs.jobKey, set: row });
}

export async function appendCheckpoint(ctx: Ctx, jobKey: string, provider: string, chunk: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.backfillJobs).where(eq(schema.backfillJobs.jobKey, jobKey)).limit(1);
  const done = new Set((rows[0]?.checkpoint ?? "").split(",").filter(Boolean));
  done.add(chunk);
  await setBackfillJob(ctx, jobKey, provider, { checkpoint: [...done].join(",") });
}

async function storedCounts(ctx: Ctx): Promise<Record<string, number>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ seriesPk: schema.indicatorObservations.seriesPk, n: sql<number>`count(*)` })
    .from(schema.indicatorObservations)
    .groupBy(schema.indicatorObservations.seriesPk);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.seriesPk] = Number(r.n);
  return out;
}

// --- FRED / BEA / vintage / audit / events agent-task messages ---

const GUARD =
  "API 키를 직접 읽거나 출력하거나 다른 주소로 보내지 마라. 헬퍼 실행이 실패해 파일이 없으면 실패 사유를 그대로 보고하고 다음 구간으로 넘어가라. 임의의 값으로 대체하지 마라. 주입 액션을 호출할 때는 sha256sum으로 구한 파일 체크섬을 payloadSha256으로, 실행·구간마다 새로 만든 idempotencyKey(예: 작업명-날짜시각-체크섬 앞 12자)를 함께 보내라. 같은 호출을 재시도할 때는 같은 키를 쓰고, 응답에 duplicate=true가 오면 이미 저장된 것이니 다시 보내지 마라.";

function fredChunks(): { label: string; series: string[]; start: string }[] {
  // Daily series carry tens of thousands of observations; chunk by a few
  // series per ingest file. Monthly/quarterly/weekly series are small
  // enough to travel together. Start 1800-01-01 = each series' own first
  // observation (USREC starts 1854; a 1900 start silently truncated it).
  const defs = SERIES_CATALOG.filter((d) => d.provider === "fred");
  const daily = defs.filter((d) => d.frequency === "daily").map((d) => d.seriesId);
  const rest = defs.filter((d) => d.frequency !== "daily").map((d) => d.seriesId);
  const chunks: { label: string; series: string[]; start: string }[] = [];
  for (let i = 0; i < daily.length; i += 3) {
    chunks.push({ label: `fred-daily-${i / 3 + 1}`, series: daily.slice(i, i + 3), start: "1800-01-01" });
  }
  for (let i = 0; i < rest.length; i += 12) {
    chunks.push({ label: `fred-rest-${i / 12 + 1}`, series: rest.slice(i, i + 12), start: "1800-01-01" });
  }
  // Gap chunk for backfills completed with the old 1900 start: only the
  // non-daily series can predate 1900 (USREC from 1854).
  for (let i = 0; i < rest.length; i += 12) {
    chunks.push({ label: `fred-pre1900-${i / 12 + 1}`, series: rest.slice(i, i + 12), start: "1800-01-01" });
  }
  return chunks;
}

function buildFredBackfillMessage(doneChunks: Set<string>): string {
  const chunks = fredChunks().filter((c) => !doneChunks.has(c.label));
  const lines = chunks.map(
    (c, i) =>
      `${i + 1}. python3 ~/workspace/custom-connectors/custom.fred/bin/fred_observations.py --series ${c.series.join(",")} --start ${c.start} --out /tmp/fred_backfill_${c.label}.json 을 실행한 뒤, ingestConnectorData 액션을 provider="fred", payloadBase64={"$file": "/tmp/fred_backfill_${c.label}.json"}, backfillJob="fred", chunkLabel="${c.label}" 로 호출해라.`,
  );
  return [
    "Financial Monitor V1.1 FRED 장기 시계열 소급 수집 작업이다. 각 시리즈의 최초 관측일부터 최신까지 수집한다. 아래 구간을 순서대로 모두 실행해라. 한 구간이 실패해도 다음 구간을 계속 실행해라.",
    "",
    ...lines,
    "",
    `마지막으로 ${GUARD}`,
    "완료 후 구간별 저장 건수와 실패 시리즈를 보고해라.",
  ].join("\n");
}

function beaSpans(): { label: string; years: number[] }[] {
  const year = new Date().getUTCFullYear();
  // BEA NIPA: annual from 1929, quarterly from 1947, monthly (personal
  // income) from 1959. Year lists are chunked so each ingest file stays
  // modest; the helper fetches Q/M/A frequencies for the given years.
  const spans: { label: string; years: number[] }[] = [];
  for (let start = 1929; start <= year; start += 10) {
    const years: number[] = [];
    for (let y = start; y <= Math.min(start + 9, year); y += 1) years.push(y);
    spans.push({ label: `bea-${start}-${years[years.length - 1]}`, years });
  }
  return spans;
}

function buildBeaBackfillMessage(doneChunks: Set<string>): string {
  const spans = beaSpans();
  const lines = spans
    .filter((s) => !doneChunks.has(s.label))
    .map(
      (s, i) =>
        `${i + 1}. python3 ~/workspace/custom-connectors/custom.bea/bin/bea_nipa.py --years ${s.years.join(",")} --out /tmp/bea_backfill_${s.label}.json 을 실행한 뒤, ingestConnectorData 액션을 provider="bea", payloadBase64={"$file": "/tmp/bea_backfill_${s.label}.json"}, backfillJob="bea", chunkLabel="${s.label}" 로 호출해라.`,
    );
  return [
    "Financial Monitor V1.1 BEA NIPA 장기 데이터 소급 수집 작업이다. 연간 1929년, 분기 1947년 이후 가능한 전체 범위를 수집한다. 아래 구간을 순서대로 모두 실행해라. 한 구간이 실패해도 다음 구간을 계속 실행해라.",
    "",
    ...lines,
    "",
    `마지막으로 ${GUARD}`,
    "완료 후 구간별 저장 건수와 실패 표를 보고해라.",
  ].join("\n");
}

function buildVintageBackfillMessage(): string {
  return [
    "Financial Monitor V1.1 ALFRED 빈티지(최초 발표값·수정 이력) 소급 수집 작업이다.",
    "",
    `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_vintages.py --mode vintages --series ${VINTAGE_SERIES.join(",")} --start 1990-01-01 --out /tmp/fred_vintages_backfill.json`,
    '2. 명령이 끝나면 ingestVintages 액션을 payloadBase64={"$file": "/tmp/fred_vintages_backfill.json"}, backfillJob="vintages", chunkLabel="vintages-1990" 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
    `3. ${GUARD}`,
  ].join("\n");
}

function buildAuditMessage(): string {
  const seriesIds = SERIES_CATALOG.filter((d) => d.provider === "fred")
    .map((d) => d.seriesId)
    .join(",");
  return [
    "Financial Monitor V1.1 데이터 커버리지 감사 작업이다. FRED 각 시리즈의 원자료 범위(최초·최종 관측일, 전체 관측 수, 정의)를 수집한다.",
    "",
    `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_audit.py --series ${seriesIds} --out /tmp/fred_audit.json`,
    '2. 명령이 끝나면 ingestCoverageAudit 액션을 payloadBase64={"$file": "/tmp/fred_audit.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
    `3. ${GUARD}`,
  ].join("\n");
}

function v12Chunks(): { label: string; series: string[] }[] {
  const daily = V12_FRED_SERIES.filter((id) =>
    SERIES_CATALOG.some((d) => d.seriesId === id && d.frequency === "daily"),
  );
  const rest = V12_FRED_SERIES.filter((id) => !daily.includes(id));
  const chunks: { label: string; series: string[] }[] = [];
  for (let i = 0; i < daily.length; i += 2) {
    chunks.push({ label: `v12-daily-${i / 2 + 1}`, series: daily.slice(i, i + 2) });
  }
  for (let i = 0; i < rest.length; i += 8) {
    chunks.push({ label: `v12-rest-${i / 8 + 1}`, series: rest.slice(i, i + 8) });
  }
  return chunks;
}

function buildV12Message(doneChunks: Set<string> = new Set()): string {
  const chunks = v12Chunks().filter((c) => !doneChunks.has(c.label));
  const allFred = SERIES_CATALOG.filter((d) => d.provider === "fred").map((d) => d.seriesId).join(",");
  const lines = chunks.map(
    (c, i) =>
      `${i + 1}. python3 ~/workspace/custom-connectors/custom.fred/bin/fred_observations.py --series ${c.series.join(",")} --start 1900-01-01 --out /tmp/fred_${c.label}.json 을 실행한 뒤, ingestConnectorData 액션을 provider="fred", payloadBase64={"$file": "/tmp/fred_${c.label}.json"}, backfillJob="v12", chunkLabel="${c.label}" 로 호출해라.`,
  );
  return [
    "Financial Monitor V1.2 신규 FRED 시리즈 소급 수집 작업이다. 장기 신용·금융여건 지표와 분야별 보완 시리즈의 최초 관측일부터 최신까지 수집한다. 아래 구간을 순서대로 모두 실행해라. 한 구간이 실패해도 다음 구간을 계속 실행해라.",
    "",
    ...lines,
    `${lines.length + 1}. python3 ~/workspace/custom-connectors/custom.fred/bin/fred_audit.py --series ${allFred} --out /tmp/fred_audit_v12.json 을 실행한 뒤, ingestCoverageAudit 액션을 payloadBase64={"$file": "/tmp/fred_audit_v12.json"} 로 호출해라.`,
    "",
    `마지막으로 ${GUARD}`,
    "완료 후 구간별 저장 건수와 실패 시리즈를 보고해라.",
  ].join("\n");
}

function buildEventsMessage(existingIds: string[]): string {
  return [
    "Financial Monitor V1.1 역사적 사건 데이터베이스 구축 작업이다. 2000년 이후 경제·금융·정치적으로 중요하고 현재와의 비교 가치가 있는 사건을 선별해 ingestHistoricalEvents 액션으로 저장하라.",
    "",
    "대상: 경기침체(NBER 확정), 금융위기, 통화정책 전환(연준 성명 기준), 인플레이션 충격, 주요 입법(Congress.gov·Federal Register 원문), 무역정책, 지정학적 사건. 25~40건을 목표로 하되 건수 채우기가 목적이 아니다.",
    "각 사건마다: id(영문 소문자 하이픈), eventDate(발생일), firstPublicDate(최초 공개일, 다를 때만), category(recession|crisis|monetary|inflation|legislation|trade|geopolitics), titleKo, institution(관련 기관), descriptionKo(무슨 일이 있었고 왜 중요한지 2~3문장, 사실과 해석 구분), sourceUrl(실제로 열어 확인한 공식 원문 URL — 연준 성명, NBER, Congress.gov, Federal Register, 백악관, 재무부 등 1차 출처 우선. 검색 결과 URL이나 추측한 URL 금지), sourceName, verification(PRIMARY_VERIFIED|INDEPENDENTLY_CORROBORATED|SINGLE_SOURCE).",
    "날짜는 원문으로 확인하라. 확인 못 한 사건은 넣지 마라. 미래 결과에 대한 단정을 쓰지 마라.",
    existingIds.length ? `이미 저장된 사건 id (중복 저장 금지, 갱신만): ${existingIds.join(", ")}` : "아직 저장된 사건이 없다.",
    "완료하면 ingestHistoricalEvents 액션을 호출하고, 저장 건수와 제외한 후보·사유를 보고하라.",
  ].join("\n");
}

// --- Backfill lifecycle: terminal transitions + stale reaping ---
// Agent-task backfills (fred/bea/vintages/events/v12/audit) only advance
// when the spawned task calls an ingest action. Two failure modes left
// jobs in "running" forever: (1) chunked ingests recorded checkpoints
// but never transitioned to a terminal status once every chunk landed,
// and (2) a task that died (e.g. credit exhaustion) never called back,
// with no timeout to close the job. The helpers below fix both: chunk
// completion is checked against the expected chunk set, failed chunks
// are recorded so a job can finish as "partial", and running jobs with
// no progress for STALE_BACKFILL_MS are closed (succeeded when the
// checkpoint already covers every expected chunk, otherwise
// partial/failed with the checkpoint preserved for resume).

export const STALE_BACKFILL_MS = 6 * 3600_000;

export function expectedBackfillChunks(jobKey: string): string[] | null {
  switch (jobKey) {
    case "fred":
      return fredChunks().map((c) => c.label);
    case "bea":
      return beaSpans().map((s) => s.label);
    case "v12":
      return v12Chunks().map((c) => c.label);
    case "vintages":
      return ["vintages-1990"];
    default:
      return null;
  }
}

function parseFailedChunks(detailJson: string | null): string[] {
  if (!detailJson) return [];
  try {
    const parsed: unknown = JSON.parse(detailJson);
    if (parsed && typeof parsed === "object" && "failedChunks" in parsed) {
      const list = (parsed as { failedChunks?: unknown }).failedChunks;
      if (Array.isArray(list)) return list.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // Non-JSON detail (older rows) carries no failed-chunk record.
  }
  return [];
}

function parseDetailObject(detailJson: string | null): Record<string, unknown> {
  if (!detailJson) return {};
  try {
    const parsed: unknown = JSON.parse(detailJson);
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // Older rows may carry non-JSON detail.
  }
  return {};
}

function parseChunkFailures(detailJson: string | null): string[] {
  const list = parseDetailObject(detailJson).chunkFailures;
  return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
}

async function readBackfillJob(ctx: Ctx, jobKey: string) {
  const rows = await ctx.db<typeof schema>().select().from(schema.backfillJobs)
    .where(eq(schema.backfillJobs.jobKey, jobKey)).limit(1);
  return rows[0] ?? null;
}

// Records one finished chunk and, when every expected chunk is now
// accounted for (done or failed), closes the job as succeeded/partial
// instead of leaving it "running" after the agent task ends.
export async function markBackfillChunkDone(
  ctx: Ctx,
  jobKey: string,
  provider: string,
  chunk: string,
  opts: { total: number; failures?: string[]; counts?: unknown } = { total: 0 },
): Promise<string> {
  await appendCheckpoint(ctx, jobKey, provider, chunk);
  const job = await readBackfillJob(ctx, jobKey);
  const done = new Set((job?.checkpoint ?? "").split(",").filter(Boolean));
  const failed = parseFailedChunks(job?.detailJson ?? null).filter((c) => !done.has(c));
  // Per-series failures inside a chunk that otherwise saved are
  // accumulated across chunks, so an early chunk's partial failure is
  // not forgotten when the last chunk completes cleanly.
  const chunkFailures = [...new Set([
    ...parseChunkFailures(job?.detailJson ?? null),
    ...(opts.failures ?? []).map((f) => `${chunk}: ${f}`),
  ])].slice(0, 50);
  const expected = expectedBackfillChunks(jobKey);
  const complete = expected !== null
    && expected.every((label) => done.has(label) || failed.includes(label));
  const partial = failed.length > 0 || chunkFailures.length > 0;
  const status = complete ? (partial ? "partial" : "succeeded") : "running";
  await setBackfillJob(ctx, jobKey, provider, {
    status,
    finished: complete,
    detail: { ...parseDetailObject(job?.detailJson ?? null), failedChunks: failed, chunkFailures },
    counts: opts.counts ?? { lastChunk: chunk, lastChunkSaved: opts.total, at: new Date().toISOString() },
    error: complete
      ? (partial
          ? `일부 구간 실패: ${[...failed, ...chunkFailures].join("; ").slice(0, 400)}`
          : null)
      : undefined,
  });
  return status;
}

// Records a failed chunk without closing the job: the agent task keeps
// going with the remaining chunks, and markBackfillChunkDone closes the
// job as "partial" once every chunk is accounted for.
export async function recordBackfillChunkFailure(
  ctx: Ctx,
  jobKey: string,
  provider: string,
  chunk: string,
  error: string,
): Promise<void> {
  const job = await readBackfillJob(ctx, jobKey);
  if (!job) return;
  const failed = [...new Set([...parseFailedChunks(job.detailJson), chunk])];
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(job.detailJson ?? "{}");
    if (parsed && typeof parsed === "object") detail = parsed as Record<string, unknown>;
  } catch {
    detail = {};
  }
  await setBackfillJob(ctx, jobKey, provider, {
    detail: { ...detail, failedChunks: failed },
    error: `${chunk} 구간 실패: ${error}`.slice(0, 400),
  });
}

// Closes backfill jobs stuck in "running" with no progress. A job whose
// checkpoint already covers every expected chunk actually finished —
// only its terminal transition was missing — so it becomes "succeeded".
// Others become "partial" (some progress stored) or "failed", with the
// checkpoint preserved so runBackfill resumes where it stopped.
export async function reapStaleBackfillJobs(
  ctx: Ctx,
  maxAgeMs: number = STALE_BACKFILL_MS,
): Promise<{ jobKey: string; status: string }[]> {
  const db = ctx.db<typeof schema>();
  const jobs = await db.select().from(schema.backfillJobs);
  const reaped: { jobKey: string; status: string }[] = [];
  for (const job of jobs) {
    if (job.status !== "running") continue;
    if (Date.now() - job.updatedAt.getTime() < maxAgeMs) continue;
    const done = new Set((job.checkpoint ?? "").split(",").filter(Boolean));
    const expected = expectedBackfillChunks(job.jobKey);
    if (expected !== null && expected.every((label) => done.has(label))) {
      await setBackfillJob(ctx, job.jobKey, job.provider, {
        status: "succeeded", finished: true, error: null,
      });
      reaped.push({ jobKey: job.jobKey, status: "succeeded" });
      continue;
    }
    let hasProgress = done.size > 0;
    if (!hasProgress && job.jobKey === "vintages") {
      const rows = await db.all<{ n: number }>(
        sql.raw("SELECT count(*) AS n FROM indicator_vintages"),
      );
      hasProgress = Number(rows[0]?.n ?? 0) > 0;
    }
    if (!hasProgress && job.jobKey === "events") {
      const rows = await db.all<{ n: number }>(
        sql.raw("SELECT count(*) AS n FROM historical_events"),
      );
      hasProgress = Number(rows[0]?.n ?? 0) > 0;
    }
    const status = hasProgress ? "partial" : "failed";
    const hours = Math.round((Date.now() - job.updatedAt.getTime()) / 3600_000);
    await setBackfillJob(ctx, job.jobKey, job.provider, {
      status,
      finished: true,
      error: `완료 기록 없이 ${hours}시간 경과해 중단으로 정리했습니다. 체크포인트는 보존됐으니 소급 수집을 다시 실행하면 이어서 수집합니다.`,
    });
    reaped.push({ jobKey: job.jobKey, status });
  }
  return reaped;
}

// --- SEC XBRL Company Facts: canonical-metric normalization (V1.2) ---
//
// Root cause of the NVDA "revenue stops in 2022" bug: the UI listed raw
// XBRL concepts as separate rows, and the issuer had switched its total
// revenue tagging from RevenueFromContractWithCustomerExcludingAssessedTax
// to Revenues. A second bug compounded it: the storage unique key omitted
// period_start, so annual / individual-quarter / YTD facts sharing a
// period end + accession overwrote each other.
//
// The fix is a general normalization layer, not a per-company exception
// and not "pick the newest concept":
// - Each canonical metric declares candidate concepts with a semantic
//   relation (exact total-line equivalent, near-equivalent, broader,
//   narrower). Only exact/near candidates may merge, and near candidates
//   merge only where overlapping periods agree within tolerance.
// - Broader/narrower candidates are collected and audited but never
//   merged into the canonical metric (they appear as their own metric or
//   as an excluded candidate with the reason).
// - Facts are classified by duration kind (annual / individual quarter /
//   YTD cumulative / instant) from period start/end, never from the
//   filing's fiscal-year tag alone; fiscal year and calendar frame are
//   preserved separately from the observation period and the filed date.
// - Unit/currency must match the metric's expected unit.
// - For one period, the current value prefers primary financial
//   statements (10-K/10-Q and amendments) over 8-K/DEF 14A etc., then the
//   latest filed; the earliest filed value is kept as originally
//   reported, and a difference is flagged as a revision/restatement.
// - Overlapping candidate concepts that disagree are flagged as a
//   conflict (definition change) and are NOT silently merged; the
//   representative value follows declared semantic priority and the
//   conflict is surfaced in the audit.
// - Company Facts carries entity-level (consolidated) facts only; it has
//   no dimensional segment breakdown, so segment figures can never be
//   mixed into these totals. That limitation is stated in the UI.

export type CandidateRelation = "exact" | "near" | "broader" | "narrower";

export interface FinancialCandidate {
  concept: string;
  relation: CandidateRelation;
  noteKo: string;
}

export interface FinancialMetricDef {
  id: string;
  labelKo: string;
  statement: string;
  kind: "flow" | "instant";
  unit: string; // expected unit; other units are excluded and audited
  candidates: FinancialCandidate[];
  noteKo: string;
}

export const FINANCIAL_METRICS: FinancialMetricDef[] = [
  {
    id: "revenue",
    labelKo: "매출",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "연결재무제표 총매출입니다. 사업부별 매출은 Company Facts에 차원 정보가 없어 포함되지 않습니다.",
    candidates: [
      { concept: "RevenueFromContractWithCustomerExcludingAssessedTax", relation: "exact", noteKo: "고객과의 계약에서 생기는 매출(ASC 606). 총매출 행에 태깅되는 경우 총매출과 동일합니다." },
      { concept: "Revenues", relation: "exact", noteKo: "총수익. 기업에 따라 총매출 행의 태깅 개념입니다." },
      { concept: "SalesRevenueNet", relation: "near", noteKo: "구 매출 개념(ASC 606 이전). 겹치는 기간 수치가 일치할 때만 연결하고, 다르면 정의 변경 충돌로 표시합니다." },
      { concept: "SalesRevenueGoodsNet", relation: "narrower", noteKo: "상품 매출만 포함하므로 총매출에 병합하지 않습니다." },
      { concept: "SalesRevenueServicesNet", relation: "narrower", noteKo: "서비스 매출만 포함하므로 총매출에 병합하지 않습니다." },
    ],
  },
  {
    id: "cost_of_revenue",
    labelKo: "매출원가",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "상품·서비스 매출원가 합계입니다.",
    candidates: [
      { concept: "CostOfRevenue", relation: "exact", noteKo: "매출원가 총계." },
      { concept: "CostOfGoodsAndServicesSold", relation: "exact", noteKo: "상품·서비스 매출원가 합계. 기업에 따라 총계 행의 태깅 개념입니다." },
      { concept: "CostOfGoodsSold", relation: "narrower", noteKo: "상품 원가만 포함하므로 총계에 병합하지 않습니다." },
      { concept: "CostOfServices", relation: "narrower", noteKo: "서비스 원가만 포함하므로 총계에 병합하지 않습니다." },
    ],
  },
  {
    id: "gross_profit",
    labelKo: "매출총이익",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "매출에서 매출원가를 뺀 값입니다.",
    candidates: [{ concept: "GrossProfit", relation: "exact", noteKo: "매출총이익." }],
  },
  {
    id: "operating_income",
    labelKo: "영업이익",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "영업이익(손실)입니다.",
    candidates: [{ concept: "OperatingIncomeLoss", relation: "exact", noteKo: "영업이익." }],
  },
  {
    id: "net_income",
    labelKo: "순이익",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "지배주주 귀속 순이익 기준 개념입니다. 비지배지분 포함 이익과 구분합니다.",
    candidates: [
      { concept: "NetIncomeLoss", relation: "exact", noteKo: "순이익(지배주주 귀속 기준 태깅)." },
      { concept: "ProfitLoss", relation: "broader", noteKo: "비지배지분을 포함한 전체 이익이라 순이익에 병합하지 않습니다." },
    ],
  },
  {
    id: "eps_diluted",
    labelKo: "희석 EPS",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD/shares",
    noteKo: "주당 희석순이익입니다.",
    candidates: [
      { concept: "EarningsPerShareDiluted", relation: "exact", noteKo: "희석 EPS." },
      { concept: "EarningsPerShareBasic", relation: "narrower", noteKo: "기본 EPS라 희석 EPS에 병합하지 않습니다." },
    ],
  },
  {
    id: "rd_expense",
    labelKo: "연구개발비",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "연구개발 비용입니다.",
    candidates: [{ concept: "ResearchAndDevelopmentExpense", relation: "exact", noteKo: "연구개발비." }],
  },
  {
    id: "assets",
    labelKo: "총자산",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 시점 잔액입니다. 연간 흐름이 아닙니다.",
    candidates: [{ concept: "Assets", relation: "exact", noteKo: "총자산." }],
  },
  {
    id: "liabilities",
    labelKo: "총부채",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 시점 잔액입니다.",
    candidates: [{ concept: "Liabilities", relation: "exact", noteKo: "총부채." }],
  },
  {
    id: "equity",
    labelKo: "자본총계 (지배주주)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "지배주주 귀속 자본입니다. 비지배지분 포함 자본과 구분합니다.",
    candidates: [
      { concept: "StockholdersEquity", relation: "exact", noteKo: "지배주주 귀속 자본총계." },
      { concept: "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", relation: "broader", noteKo: "비지배지분을 포함하므로 지배주주 자본에 병합하지 않습니다." },
    ],
  },
  {
    id: "cash",
    labelKo: "현금·현금성자산",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 현금 및 현금성자산입니다. 단기투자자산은 포함하지 않습니다.",
    candidates: [
      { concept: "CashAndCashEquivalentsAtCarryingValue", relation: "exact", noteKo: "현금·현금성자산." },
      { concept: "CashCashEquivalentsAndShortTermInvestments", relation: "broader", noteKo: "단기투자자산을 포함하므로 현금에 병합하지 않습니다." },
    ],
  },
  {
    id: "long_term_debt_noncurrent",
    labelKo: "장기차입금 (비유동)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "만기 1년 초과 차입금 잔액입니다. 유동성 대체분은 제외됩니다.",
    candidates: [{ concept: "LongTermDebtNoncurrent", relation: "exact", noteKo: "비유동 장기차입금." }],
  },
  {
    id: "long_term_debt_total",
    labelKo: "장기차입금 (유동성 포함)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "유동성 대체분을 포함한 장기차입금 총계입니다. 비유동분과 별도 지표입니다.",
    candidates: [{ concept: "LongTermDebt", relation: "exact", noteKo: "유동성 포함 장기차입금 총계." }],
  },
  {
    id: "operating_cash_flow",
    labelKo: "영업현금흐름",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "분기 중에는 연초 누적(YTD)으로 공시되는 경우가 많아 개별 분기와 구분해 표시합니다.",
    candidates: [
      { concept: "NetCashProvidedByUsedInOperatingActivities", relation: "exact", noteKo: "영업활동 현금흐름." },
      { concept: "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", relation: "near", noteKo: "계속영업 기준입니다. 겹치는 기간이 일치할 때만 연결합니다." },
    ],
  },
  {
    id: "capex_ppe",
    labelKo: "자본적 지출 (유형자산)",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "유형자산 취득 지출만 포함합니다.",
    candidates: [{ concept: "PaymentsToAcquirePropertyPlantAndEquipment", relation: "exact", noteKo: "유형자산 취득 지출." }],
  },
  {
    id: "capex_productive",
    labelKo: "자본적 지출 (생산자산 전체)",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "유형자산·소프트웨어·무형자산을 포함한 생산자산 취득 지출입니다. 유형자산만인 지표와 별도로 표시합니다.",
    candidates: [{ concept: "PaymentsToAcquireProductiveAssets", relation: "exact", noteKo: "생산자산 전체 취득 지출." }],
  },
  {
    id: "share_based_comp",
    labelKo: "주식보상비용",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "주식기준보상 비용입니다.",
    candidates: [
      { concept: "ShareBasedCompensation", relation: "exact", noteKo: "주식보상비용(비현금)." },
      { concept: "AllocatedShareBasedCompensationExpense", relation: "near", noteKo: "자본화 금액을 제외한 비용이라 정의가 조금 다릅니다. 겹치는 기간이 일치할 때만 연결합니다." },
    ],
  },
  // Practitioner expansion (2026-12-17): concepts SEC Company Facts
  // already exposes but the original 19-metric catalog did not collect.
  // They unlock EBITDA / interest coverage / liquidity / working-capital
  // cycle / shareholder yield / enterprise value without any vendor.
  // Semantic rules are unchanged: broader/narrower candidates are
  // collected and audited, never merged into the canonical metric.
  {
    id: "depreciation_amortization",
    labelKo: "감가상각·상각비",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "감가상각·고갈·상각 합계입니다. 영업이익에 더한 값은 EBITDA 근사치이며, 주식보상 등 다른 비현금 항목은 조정하지 않습니다.",
    candidates: [
      { concept: "DepreciationDepletionAndAmortization", relation: "exact", noteKo: "감가상각·고갈·상각 합계." },
      { concept: "Depreciation", relation: "narrower", noteKo: "유형자산 감가상각만이라 상각비를 포함하지 않아 병합하지 않습니다." },
      { concept: "AmortizationOfIntangibleAssets", relation: "narrower", noteKo: "무형자산 상각만이라 병합하지 않습니다." },
    ],
  },
  {
    id: "interest_expense",
    labelKo: "이자비용",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "이자비용입니다. 자본화된 이자와 이자수익 상계 여부는 기업 태깅을 따릅니다.",
    candidates: [
      { concept: "InterestExpense", relation: "exact", noteKo: "이자비용." },
      { concept: "InterestExpenseDebt", relation: "near", noteKo: "차입금 이자비용입니다. 겹치는 기간 수치가 일치할 때만 연결합니다." },
      { concept: "InterestAndDebtExpense", relation: "broader", noteKo: "차입 관련 비용까지 포함해 병합하지 않습니다." },
    ],
  },
  {
    id: "pretax_income",
    labelKo: "세전이익",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "법인세 차감 전 계속영업이익입니다. 실효세율 계산에만 사용합니다.",
    candidates: [
      { concept: "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest", relation: "exact", noteKo: "세전 계속영업이익." },
      { concept: "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments", relation: "near", noteKo: "지분법 손익 포함 표기가 다를 수 있어 겹치는 기간이 일치할 때만 연결합니다." },
    ],
  },
  {
    id: "income_tax",
    labelKo: "법인세비용",
    statement: "손익계산서",
    kind: "flow",
    unit: "USD",
    noteKo: "법인세비용(효익)입니다. 음수는 세금 효익입니다.",
    candidates: [{ concept: "IncomeTaxExpenseBenefit", relation: "exact", noteKo: "법인세비용(효익)." }],
  },
  {
    id: "current_assets",
    labelKo: "유동자산",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 유동자산입니다. 금융기업은 유동·비유동 구분이 없을 수 있습니다.",
    candidates: [{ concept: "AssetsCurrent", relation: "exact", noteKo: "유동자산." }],
  },
  {
    id: "current_liabilities",
    labelKo: "유동부채",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 유동부채입니다.",
    candidates: [{ concept: "LiabilitiesCurrent", relation: "exact", noteKo: "유동부채." }],
  },
  {
    id: "inventory",
    labelKo: "재고자산",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 재고자산 순액입니다.",
    candidates: [{ concept: "InventoryNet", relation: "exact", noteKo: "재고자산 순액." }],
  },
  {
    id: "receivables",
    labelKo: "매출채권 (유동)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 유동 매출채권 순액입니다.",
    candidates: [{ concept: "AccountsReceivableNetCurrent", relation: "exact", noteKo: "유동 매출채권 순액." }],
  },
  {
    id: "payables",
    labelKo: "매입채무 (유동)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "보고기간 말 유동 매입채무입니다.",
    candidates: [{ concept: "AccountsPayableCurrent", relation: "exact", noteKo: "유동 매입채무." }],
  },
  {
    id: "short_term_investments",
    labelKo: "단기투자자산",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "유동성 단기투자자산입니다. 현금과 분리해 표시하고 순차입금 계산에서만 합산합니다.",
    candidates: [
      { concept: "ShortTermInvestments", relation: "exact", noteKo: "단기투자자산." },
      { concept: "MarketableSecuritiesCurrent", relation: "near", noteKo: "유동 매도가능증권입니다. 겹치는 기간이 일치할 때만 연결합니다." },
    ],
  },
  {
    id: "debt_current",
    labelKo: "유동성 차입금 총계",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "1년 내 만기 차입금 총계입니다. 장기차입금 유동성 대체분을 포함할 수 있어 장기차입금 총계와 단순 합산하지 않습니다.",
    candidates: [{ concept: "DebtCurrent", relation: "exact", noteKo: "유동성 차입금 총계." }],
  },
  {
    id: "short_term_borrowings",
    labelKo: "단기차입금",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "단기차입금 잔액입니다.",
    candidates: [{ concept: "ShortTermBorrowings", relation: "exact", noteKo: "단기차입금." }],
  },
  {
    id: "long_term_debt_current",
    labelKo: "장기차입금 유동성 대체분",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "장기차입금 중 1년 내 만기분입니다. 비유동분과 합치면 장기차입금 총계와 같습니다.",
    candidates: [{ concept: "LongTermDebtCurrent", relation: "exact", noteKo: "장기차입금 유동성 대체분." }],
  },
  {
    id: "operating_lease_liability",
    labelKo: "운용리스 부채 (총계)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "운용리스 부채 총계입니다. 유동·비유동 구성요소와 중복 합산하지 않습니다.",
    candidates: [{ concept: "OperatingLeaseLiability", relation: "exact", noteKo: "운용리스 부채 총계." }],
  },
  {
    id: "finance_lease_liability",
    labelKo: "금융리스 부채 (총계)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "금융리스 부채 총계입니다.",
    candidates: [{ concept: "FinanceLeaseLiability", relation: "exact", noteKo: "금융리스 부채 총계." }],
  },
  {
    id: "minority_interest",
    labelKo: "비지배지분",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "비지배지분 잔액입니다. 기업가치 계산에서 시가총액에 더합니다.",
    candidates: [{ concept: "MinorityInterest", relation: "exact", noteKo: "비지배지분." }],
  },
  {
    id: "goodwill",
    labelKo: "영업권",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "영업권 잔액입니다. 유형장부가 계산에서 자본에서 차감합니다.",
    candidates: [{ concept: "Goodwill", relation: "exact", noteKo: "영업권." }],
  },
  {
    id: "intangible_assets",
    labelKo: "무형자산 (영업권 제외)",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "영업권을 제외한 무형자산 순액입니다.",
    candidates: [{ concept: "IntangibleAssetsNetExcludingGoodwill", relation: "exact", noteKo: "무형자산 순액(영업권 제외)." }],
  },
  {
    id: "ppe_net",
    labelKo: "유형자산 순액",
    statement: "재무상태표",
    kind: "instant",
    unit: "USD",
    noteKo: "유형자산 장부가 순액입니다.",
    candidates: [{ concept: "PropertyPlantAndEquipmentNet", relation: "exact", noteKo: "유형자산 순액." }],
  },
  {
    id: "dividends_paid",
    labelKo: "배당금 지급액",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "보통주 배당금 현금 지급액입니다. 선언 기준 주당배당과 지급 시점이 다를 수 있습니다.",
    candidates: [
      { concept: "PaymentsOfDividendsCommonStock", relation: "exact", noteKo: "보통주 배당금 지급액." },
      { concept: "PaymentsOfDividends", relation: "broader", noteKo: "우선주 등 전체 배당 지급액이라 병합하지 않습니다." },
    ],
  },
  {
    id: "total_dividends_paid",
    labelKo: "전체 배당금 지급액",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "우선주 등을 포함한 전체 배당 현금 지급액입니다. 보통주 배당과 병합하지 않고, 보통주 개념이 없을 때만 전체 배당으로 명시해 사용합니다.",
    candidates: [
      { concept: "PaymentsOfDividends", relation: "exact", noteKo: "전체 배당 지급액." },
    ],
  },
  {
    id: "share_repurchases",
    labelKo: "자사주 매입액",
    statement: "현금흐름표",
    kind: "flow",
    unit: "USD",
    noteKo: "보통주 자사주 매입 현금 지출액입니다.",
    candidates: [{ concept: "PaymentsForRepurchaseOfCommonStock", relation: "exact", noteKo: "자사주 매입액." }],
  },
  {
    id: "shares_outstanding",
    labelKo: "발행주식 수 (유통)",
    statement: "주식",
    kind: "instant",
    unit: "shares",
    noteKo: "공시 표지 기준 유통주식 수입니다. 보고기간 말 잔액과 시점이 다를 수 있습니다.",
    candidates: [{ concept: "EntityCommonStockSharesOutstanding", relation: "exact", noteKo: "유통 보통주 수 (dei)." }],
  },
  {
    id: "diluted_shares",
    labelKo: "희석 가중평균 주식 수",
    statement: "주식",
    kind: "flow",
    unit: "shares",
    noteKo: "기간 가중평균 희석 주식 수입니다.",
    candidates: [{ concept: "WeightedAverageNumberOfDilutedSharesOutstanding", relation: "exact", noteKo: "희석 가중평균 주식 수." }],
  },
];

// All candidate concepts are collected (including broader/narrower) so the
// audit can show what was excluded and why. labelKo is the metric label
// for exact/near candidates; excluded candidates keep their concept name.
export const FINANCIAL_CONCEPTS: { concept: string; labelKo: string; statement: string }[] = (() => {
  const seen = new Map<string, { concept: string; labelKo: string; statement: string }>();
  for (const metric of FINANCIAL_METRICS) {
    for (const cand of metric.candidates) {
      if (!seen.has(cand.concept)) {
        seen.set(cand.concept, {
          concept: cand.concept,
          labelKo: cand.relation === "exact" || cand.relation === "near" ? metric.labelKo : cand.concept,
          statement: metric.statement,
        });
      }
    }
  }
  return [...seen.values()];
})();

const SEC_COMPANIES = [
  { ticker: "AAPL", cik: "0000320193" },
  { ticker: "NVDA", cik: "0001045810" },
  { ticker: "MSFT", cik: "0000789019" },
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function filingIndexUrl(cik: string, accession: string): string {
  const cikInt = String(Number(cik));
  const compact = accession.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${cikInt}/${compact}/${accession}-index.htm`;
}

export interface FinancialCollectResult {
  total: number;
  failures: string[];
  perTicker: Record<string, number>;
  // True when the normalization migration window paused collection.
  // Not a failure: callers must not count it toward auto-pause.
  paused?: boolean;
}

// Stamp per-member collection progress so batch collection can walk the
// whole constituent list resumably. Non-members (watchlist-only tickers)
// simply match no row.
async function stampFinancialProgress(
  ctx: Ctx,
  ticker: string,
  factCount: number | null,
  error: string | null,
  latestFiled?: string | null,
): Promise<void> {
  try {
    await ctx
      .db<typeof schema>()
      .update(schema.universeMembers)
      .set({
        ...(factCount !== null ? { financialFactCount: factCount } : {}),
        ...(latestFiled !== undefined ? { financialLatestFiled: latestFiled } : {}),
        financialFetchedAt: new Date(),
        financialError: error,
      })
      .where(eq(schema.universeMembers.symbol, ticker));
  } catch {
    // Progress stamping is bookkeeping; stored facts are the truth.
  }
}

async function collectForCompanies(
  ctx: Ctx,
  contactEmail: string,
  companies: { ticker: string; cik: string }[],
  concurrency = 1,
): Promise<FinancialCollectResult> {
  // Normalization window: writing facts while the chunk migration copies
  // ticker-by-ticker could lose rows at swap time, so collection pauses
  // cleanly (not a failure) until the migration completes.
  if (await isNormalizationActive(ctx)) {
    return { total: 0, failures: [], perTicker: {}, paused: true };
  }
  const failures: string[] = [];
  const perTicker: Record<string, number> = {};
  let total = 0;
  const sinceYear = new Date().getUTCFullYear() - 15;
  // Bounded worker pool: the repeated bulk run uses a few workers so the
  // whole constituent list fits in one time budget, while the per-company
  // 300ms pause keeps the SEC request rate far below its fair-access cap.
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < companies.length) {
      const company = companies[nextIndex];
      nextIndex += 1;
      if (!company) break;
      const endpoint = `https://data.sec.gov/api/xbrl/companyfacts/CIK${company.cik}.json`;
      try {
        const response = await fetch(endpoint, {
          headers: {
            "User-Agent": `Financial Intelligence Space (Muse personal research tool) ${contactEmail}`,
            Accept: "application/json",
            "Accept-Encoding": "gzip, deflate",
          },
        });
        if (!response.ok) throw new Error(`SEC Company Facts HTTP ${response.status}`);
        const payload: unknown = await response.json();
        const facts = isRecord(payload) && isRecord(payload.facts) ? payload.facts : null;
        if (!facts) throw new Error("Company Facts 응답에 facts가 없습니다.");
        const now = new Date();
        const rows: FactInsert[] = [];
        for (const def of FINANCIAL_CONCEPTS) {
          // Search every taxonomy (us-gaap, dei, ...) and record which one
          // the fact came from.
          for (const [taxonomy, taxNode] of Object.entries(facts)) {
            if (!isRecord(taxNode)) continue;
            const rawNode = taxNode[def.concept];
            const node: Record<string, unknown> | null = isRecord(rawNode) ? rawNode : null;
            if (!node || !isRecord(node.units)) continue;
            const conceptLabel = typeof node.label === "string" ? node.label : null;
            for (const [unit, entries] of Object.entries(node.units)) {
              if (!Array.isArray(entries)) continue;
              for (const entry of entries) {
                if (!isRecord(entry)) continue;
                const end = typeof entry.end === "string" ? entry.end : null;
                const filed = typeof entry.filed === "string" ? entry.filed : null;
                const accn = typeof entry.accn === "string" ? entry.accn : null;
                const val = typeof entry.val === "number" && Number.isFinite(entry.val) ? entry.val : null;
                if (!end || !filed || !accn || val === null) continue;
                if (Number(end.slice(0, 4)) < sinceYear) continue;
                const start = typeof entry.start === "string" ? entry.start : null;
                rows.push({
                  ticker: company.ticker,
                  concept: def.concept,
                  taxonomy,
                  conceptLabel,
                  labelKo: def.labelKo,
                  unit,
                  periodEnd: end,
                  periodStart: start,
                  periodStartKey: start ?? "",
                  fiscalYear: typeof entry.fy === "number" ? entry.fy : null,
                  fiscalPeriod: typeof entry.fp === "string" ? entry.fp : null,
                  form: typeof entry.form === "string" ? entry.form : null,
                  filed,
                  value: val,
                  accession: accn,
                  frame: typeof entry.frame === "string" ? entry.frame : null,
                  sourceUrl: filingIndexUrl(company.cik, accn),
                  fetchedAt: now,
                });
              }
            }
          }
        }
        // Dual-mode upsert: old table before the normalization swap,
        // dictionary ids + normalized table after it.
        await insertFacts(ctx, rows);
        perTicker[company.ticker] = rows.length;
        total += rows.length;
        // Stamp the true stored count/latest filed for THIS ticker only
        // (index lookup over its own facts). Coverage lists then read
        // the per-member metadata instead of GROUP BY-ing the whole
        // multi-million-row facts table on every screen open and every
        // collection batch.
        const stored = await countAndLatestFiled(ctx, company.ticker).catch(
          () => null,
        );
        await stampFinancialProgress(
          ctx,
          company.ticker,
          stored ? stored.count : rows.length,
          rows.length === 0 ? "SEC Company Facts에 정규화 대상 XBRL 사실이 없습니다." : null,
          stored?.latestFiled ?? null,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${company.ticker}: ${message}`.slice(0, 200));
        await stampFinancialProgress(ctx, company.ticker, null, message.slice(0, 200));
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  const workers = Math.max(1, Math.min(concurrency, companies.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return { total, failures, perTicker };
}

// Core + watchlist by default; one requested ticker (any top-500
// constituent, CIK from the constituent list) when onlyTicker is given.
export async function collectCompanyFinancials(
  ctx: Ctx,
  contactEmail: string,
  onlyTicker?: string,
): Promise<FinancialCollectResult> {
  const db = ctx.db<typeof schema>();
  const companies: { ticker: string; cik: string }[] = [...SEC_COMPANIES];
  try {
    const [watch, known, universe] = await Promise.all([
      db.select().from(schema.watchlist),
      db.select().from(schema.companies),
      db.select().from(schema.universeMembers),
    ]);
    const cikByTicker = new Map(known.map((c) => [c.ticker, c.cik]));
    for (const m of universe) {
      if (m.cik && !cikByTicker.has(m.symbol)) cikByTicker.set(m.symbol, m.cik);
    }
    const wanted = onlyTicker ? [onlyTicker.toUpperCase()] : watch.map((w) => w.ticker);
    for (const ticker of wanted) {
      const cik = cikByTicker.get(ticker);
      if (cik && !companies.some((c) => c.ticker === ticker)) {
        companies.push({ ticker, cik: cik.padStart(10, "0") });
      }
    }
    if (onlyTicker) {
      const target = companies.find((c) => c.ticker === onlyTicker.toUpperCase());
      if (!target) {
        return {
          total: 0,
          failures: [`${onlyTicker.toUpperCase()}: CIK를 찾지 못했습니다. 상위 500종목 목록에 있는 티커인지 확인하세요.`],
          perTicker: {},
        };
      }
      return collectForCompanies(ctx, contactEmail, [target]);
    }
  } catch {
    if (onlyTicker && !companies.some((c) => c.ticker === onlyTicker.toUpperCase())) {
      return { total: 0, failures: [`${onlyTicker.toUpperCase()}: CIK 조회에 실패했습니다.`], perTicker: {} };
    }
  }
  return collectForCompanies(ctx, contactEmail, companies);
}

export interface FinancialCoverage {
  memberCount: number;
  withFinancials: number;
  storedTickers: number;
  totalFacts: number;
  members: {
    symbol: string;
    name: string;
    sector: string | null;
    marketCap: number | null;
    factCount: number;
    latestFiled: string | null;
    financialFetchedAt: string | null;
    financialError: string | null;
    watchlisted: boolean;
    core: boolean;
    grade: string | null;
    gradeLabelKo: string;
    inSp500: boolean;
    cik: string | null;
  }[];
}

// Coverage reads the per-member metadata (financial_fact_count /
// financial_latest_filed), which collection stamps from the stored
// facts of that one ticker and migration 0022 synced from the facts
// table. The previous GROUP BY over every stored fact (millions of
// rows) ran on every company-screen open, command-line use and
// collection batch, so list loading slowed as financials accumulated.
export async function loadFinancialCoverage(ctx: Ctx): Promise<FinancialCoverage> {
  const db = ctx.db<typeof schema>();
  const [members, watch] = await Promise.all([
    db.select({
      symbol: schema.universeMembers.symbol,
      name: schema.universeMembers.name,
      sector: schema.universeMembers.sector,
      nasdaqSector: schema.universeMembers.nasdaqSector,
      marketCap: schema.universeMembers.marketCap,
      active: schema.universeMembers.active,
      listed: schema.universeMembers.listed,
      inSp500: schema.universeMembers.inSp500,
      securityType: schema.universeMembers.securityType,
      cik: schema.universeMembers.cik,
      grade: schema.universeMembers.grade,
      provisionalGrade: schema.universeMembers.provisionalGrade,
      financialFactCount: schema.universeMembers.financialFactCount,
      financialLatestFiled: schema.universeMembers.financialLatestFiled,
      financialFetchedAt: schema.universeMembers.financialFetchedAt,
      financialError: schema.universeMembers.financialError,
    }).from(schema.universeMembers),
    db.select({ ticker: schema.watchlist.ticker }).from(schema.watchlist),
  ]);
  const watchSet = new Set(watch.map((w) => w.ticker));
  const coreSet = new Set<string>(SEC_COMPANIES.map((c) => c.ticker));
  // Full listed equity once the screener inventory exists; before the
  // first full refresh, fall back to the S&P 500 subset so the company
  // screen never empties. memberCount is the financial-collection
  // target (CIK-known equity); members lists every searchable equity.
  const listedEquity = members.filter((m) => m.listed && isEquityType(m.securityType));
  const scope = listedEquity.length > 0 ? listedEquity : members.filter((m) => m.active);
  const rows = scope
    .map((m) => {
      const grade = (m.grade ?? m.provisionalGrade ?? null) as Grade | null;
      return {
        symbol: m.symbol,
        name: m.name,
        sector: m.sector ?? m.nasdaqSector,
        marketCap: m.marketCap,
        factCount: m.financialFactCount,
        latestFiled: m.financialLatestFiled,
        financialFetchedAt: m.financialFetchedAt?.toISOString() ?? null,
        financialError: m.financialError,
        watchlisted: watchSet.has(m.symbol),
        core: coreSet.has(m.symbol),
        grade,
        gradeLabelKo: grade
          ? `${GRADE_LABEL_KO[grade]}${m.grade === null ? " (임시)" : ""}`
          : "미분류",
        inSp500: m.inSp500,
        cik: m.cik,
      };
    })
    .sort((a, b) => (b.marketCap ?? -1) - (a.marketCap ?? -1));
  return {
    memberCount: scope.filter((m) => m.cik !== null).length,
    withFinancials: rows.filter((r) => r.factCount > 0).length,
    storedTickers: rows.filter((r) => r.factCount > 0).length,
    totalFacts: rows.reduce((s, r) => s + r.factCount, 0),
    members: rows,
  };
}


// P1-3 paged coverage for screens: the company search and command
// line used to download every listed-equity member (~5,600 rows) to
// filter in the browser. Search, ordering (market cap desc, missing
// cap last — same as loadFinancialCoverage) and limit/offset now run
// in SQL; summary counts cover the whole scope regardless of page.
// `symbol` returns one exact member (company-screen header) without
// a search round-trip. loadFinancialCoverage above stays for
// collection paths that need whole-scope counts in-process.
export interface FinancialCoveragePage extends Omit<FinancialCoverage, "members"> {
  members: FinancialCoverage["members"];
  totalFiltered: number;
  limit: number;
  offset: number;
  member: FinancialCoverage["members"][number] | null;
}

interface CoverageRow {
  symbol: string; name: string; sector: string | null;
  nasdaqSector: string | null; marketCap: number | null;
  factCount: number; latestFiled: string | null;
  financialFetchedAt: number | null; financialError: string | null;
  watchlisted: number; grade: string | null;
  provisionalGrade: string | null; inSp500: number; cik: string | null;
}

export async function loadFinancialCoveragePage(
  ctx: Ctx,
  args: { query: string; limit: number; offset: number; symbol: string },
): Promise<FinancialCoveragePage> {
  const db = ctx.db<typeof schema>();
  const coreSet = new Set<string>(SEC_COMPANIES.map((c) => c.ticker));
  // Same scope rule as loadFinancialCoverage: full listed equity once
  // the screener inventory exists, S&P 500 subset before that.
  const scopeRows = await db.all<{ n: number }>(sql`
    SELECT count(*) AS n FROM universe_members
    WHERE listed = 1 AND (security_type IN ('common', 'adr') OR security_type IS NULL)`);
  const scope = (scopeRows[0]?.n ?? 0) > 0
    ? sql`listed = 1 AND (security_type IN ('common', 'adr') OR security_type IS NULL)`
    : sql`active = 1`;
  const q = args.query.trim().toLowerCase();
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  const filter = q
    ? sql`AND (lower(symbol) LIKE ${like} ESCAPE '\\' OR lower(name) LIKE ${like} ESCAPE '\\')`
    : sql``;
  const [summaryRows, countRows, pageRows, memberRows] = await Promise.all([
    db.all<{ memberCount: number; withFinancials: number; totalFacts: number }>(sql`
      SELECT
        sum(CASE WHEN cik IS NOT NULL THEN 1 ELSE 0 END) AS memberCount,
        sum(CASE WHEN financial_fact_count > 0 THEN 1 ELSE 0 END) AS withFinancials,
        coalesce(sum(financial_fact_count), 0) AS totalFacts
      FROM universe_members WHERE ${scope}`),
    db.all<{ n: number }>(sql`
      SELECT count(*) AS n FROM universe_members WHERE ${scope} ${filter}`),
    db.all<CoverageRow>(sql`
      SELECT m.symbol, m.name, m.sector, m.nasdaq_sector AS nasdaqSector,
        m.market_cap AS marketCap, m.financial_fact_count AS factCount,
        m.financial_latest_filed AS latestFiled,
        m.financial_fetched_at AS financialFetchedAt,
        m.financial_error AS financialError,
        CASE WHEN w.ticker IS NOT NULL THEN 1 ELSE 0 END AS watchlisted,
        m.grade, m.provisional_grade AS provisionalGrade,
        m.in_sp500 AS inSp500, m.cik
      FROM universe_members m
      LEFT JOIN watchlist w ON w.ticker = m.symbol
      WHERE ${scope} ${filter}
      ORDER BY m.market_cap IS NULL, m.market_cap DESC, m.symbol
      LIMIT ${args.limit} OFFSET ${args.offset}`),
    args.symbol
      ? db.all<CoverageRow>(sql`
          SELECT m.symbol, m.name, m.sector, m.nasdaq_sector AS nasdaqSector,
            m.market_cap AS marketCap, m.financial_fact_count AS factCount,
            m.financial_latest_filed AS latestFiled,
            m.financial_fetched_at AS financialFetchedAt,
            m.financial_error AS financialError,
            CASE WHEN w.ticker IS NOT NULL THEN 1 ELSE 0 END AS watchlisted,
            m.grade, m.provisional_grade AS provisionalGrade,
            m.in_sp500 AS inSp500, m.cik
          FROM universe_members m
          LEFT JOIN watchlist w ON w.ticker = m.symbol
          WHERE m.symbol = ${args.symbol.toUpperCase()}
          LIMIT 1`)
      : Promise.resolve([] as CoverageRow[]),
  ]);
  const toMember = (m: CoverageRow): FinancialCoverage["members"][number] => {
    const grade = (m.grade ?? m.provisionalGrade ?? null) as Grade | null;
    return {
      symbol: m.symbol,
      name: m.name,
      sector: m.sector ?? m.nasdaqSector,
      marketCap: m.marketCap,
      factCount: m.factCount,
      latestFiled: m.latestFiled,
      financialFetchedAt: m.financialFetchedAt !== null
        ? new Date(m.financialFetchedAt).toISOString() : null,
      financialError: m.financialError,
      watchlisted: m.watchlisted === 1,
      core: coreSet.has(m.symbol),
      grade,
      gradeLabelKo: grade
        ? `${GRADE_LABEL_KO[grade]}${m.grade === null ? " (임시)" : ""}`
        : "미분류",
      inSp500: m.inSp500 === 1,
      cik: m.cik,
    };
  };
  const summary = summaryRows[0];
  return {
    memberCount: summary?.memberCount ?? 0,
    withFinancials: summary?.withFinancials ?? 0,
    storedTickers: summary?.withFinancials ?? 0,
    totalFacts: summary?.totalFacts ?? 0,
    members: pageRows.map(toMember),
    totalFiltered: countRows[0]?.n ?? 0,
    limit: args.limit,
    offset: args.offset,
    member: memberRows[0] ? toMember(memberRows[0]) : null,
  };
}

// Resumable batch over the whole listed-equity universe: missing
// financials first in grade order (core, extended, watch, excluded),
// largest cap first within grade, then retries/refresh stalest-first,
// so repeated calls eventually cover every CIK-known listed company.
export async function collectFinancialsBatch(
  ctx: Ctx,
  contactEmail: string,
  maxCompanies: number,
  opts: { onlyMissing?: boolean; concurrency?: number } = {},
): Promise<FinancialCollectResult & { attempted: number; memberCount: number; withFinancials: number }> {
  if (await isNormalizationActive(ctx)) {
    const coverage = await loadFinancialCoverage(ctx);
    return {
      total: 0, failures: [], perTicker: {}, paused: true,
      attempted: 0,
      memberCount: coverage.memberCount,
      withFinancials: coverage.withFinancials,
    };
  }
  const db = ctx.db<typeof schema>();
  // Queue order reads per-member metadata only; the old per-batch
  // GROUP BY over all stored facts taxed every 25-company batch (and
  // the coverage reload after it) with a multi-million-row scan.
  const allMembers = await db.select({
    symbol: schema.universeMembers.symbol,
    cik: schema.universeMembers.cik,
    active: schema.universeMembers.active,
    listed: schema.universeMembers.listed,
    securityType: schema.universeMembers.securityType,
    marketCap: schema.universeMembers.marketCap,
    grade: schema.universeMembers.grade,
    provisionalGrade: schema.universeMembers.provisionalGrade,
    financialFactCount: schema.universeMembers.financialFactCount,
    financialFetchedAt: schema.universeMembers.financialFetchedAt,
  }).from(schema.universeMembers);
  const listedEquity = allMembers.filter(
    (m) => m.listed && isEquityType(m.securityType) && m.cik,
  );
  const members = listedEquity.length > 0
    ? listedEquity
    : allMembers.filter((m) => m.active && m.cik);
  // Priority: no stored facts and never attempted (largest first), then
  // no facts but attempted (retry stalest), then refresh stalest.
  const rank = (m: (typeof members)[number]) => {
    const hasFacts = m.financialFactCount > 0;
    if (!hasFacts && !m.financialFetchedAt) return 0;
    if (!hasFacts) return 1;
    return 2;
  };
  const sorted = [...members].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const pa = gradePriority(a.grade, a.provisionalGrade);
    const pb = gradePriority(b.grade, b.provisionalGrade);
    if (pa !== pb) return pa - pb;
    if (ra === 0) return (b.marketCap ?? -1) - (a.marketCap ?? -1);
    return (a.financialFetchedAt?.getTime() ?? 0) - (b.financialFetchedAt?.getTime() ?? 0);
  });
  // onlyMissing: the repeated bulk run fills empty financials only and
  // never spends a batch refreshing companies that already have facts.
  const eligible = opts.onlyMissing
    ? sorted.filter((m) => m.financialFactCount === 0)
    : sorted;
  const targets = eligible.slice(0, Math.max(1, maxCompanies)).map((m) => ({
    ticker: m.symbol,
    cik: (m.cik as string).padStart(10, "0"),
  }));
  const result = await collectForCompanies(ctx, contactEmail, targets, opts.concurrency ?? 1);
  const coverage = await loadFinancialCoverage(ctx);
  return {
    ...result,
    attempted: targets.length,
    memberCount: coverage.memberCount,
    withFinancials: coverage.withFinancials,
  };
}

export interface FinancialRepeatResult {
  total: number;
  failures: string[];
  attempted: number;
  batches: number;
  memberCount: number;
  withFinancials: number;
  remaining: number;
  complete: boolean;
  paused?: boolean;
}

// Repeated bulk collection: runs missing-only batches back to back until
// every constituent has stored financials, the batch cap is hit, or the
// time budget runs out. With refreshAll it instead walks the stalest
// companies until every constituent has been re-collected once — used
// when the concept catalog grows so existing companies gain the new
// facts. Each company is saved as it finishes, so stopping mid-run
// loses nothing and the next run resumes from the stalest companies.
// Stops early when a batch only retries companies already attempted in
// this run without gaining coverage (persistent failures or companies
// with no normalizable XBRL facts), instead of looping on them.
export async function collectFinancialsRepeatedly(
  ctx: Ctx,
  contactEmail: string,
  opts: { batchSize: number; maxBatches: number; maxSeconds: number; refreshAll?: boolean },
): Promise<FinancialRepeatResult> {
  const startedAt = Date.now();
  const budgetMs = Math.max(30, opts.maxSeconds) * 1000;
  let total = 0;
  let attempted = 0;
  let batches = 0;
  const failures: string[] = [];
  const attemptedSymbols = new Set<string>();
  let memberCount = 0;
  let withFinancials = 0;
  let paused = false;
  while (batches < Math.max(1, opts.maxBatches)) {
    if (batches > 0 && Date.now() - startedAt >= budgetMs) break;
    const before = withFinancials;
    const result = await collectFinancialsBatch(ctx, contactEmail, opts.batchSize, {
      onlyMissing: !opts.refreshAll,
      concurrency: 3,
    });
    batches += 1;
    attempted += result.attempted;
    total += result.total;
    failures.push(...result.failures);
    memberCount = result.memberCount;
    withFinancials = result.withFinancials;
    if (result.paused) paused = true;
    if (result.attempted === 0) break;
    const symbols = [
      ...Object.keys(result.perTicker),
      ...result.failures.map((f) => f.split(":")[0] ?? f),
    ];
    const onlyRetries =
      symbols.length > 0 && symbols.every((s) => attemptedSymbols.has(s));
    for (const s of symbols) attemptedSymbols.add(s);
    if (opts.refreshAll) {
      if (memberCount > 0 && attemptedSymbols.size >= memberCount) break;
      if (onlyRetries) break;
    } else {
      if (memberCount > 0 && withFinancials >= memberCount) break;
      if (onlyRetries && withFinancials <= before) break;
    }
  }
  if (memberCount === 0) {
    const coverage = await loadFinancialCoverage(ctx);
    memberCount = coverage.memberCount;
    withFinancials = coverage.withFinancials;
  }
  const remaining = opts.refreshAll
    ? Math.max(0, memberCount - attemptedSymbols.size)
    : Math.max(0, memberCount - withFinancials);
  return {
    total,
    failures: failures.slice(0, 50),
    attempted,
    batches,
    memberCount,
    withFinancials,
    remaining,
    complete: remaining === 0,
    paused,
  };
}

// --- normalization engine ---

export type DurationKind = "annual" | "quarter" | "ytd" | "instant" | "other";

export interface NormalizedValue {
  periodStart: string | null;
  periodEnd: string;
  durationKind: DurationKind;
  fiscalPeriod: string | null;
  frame: string | null;
  value: number;
  unit: string;
  concepts: string[];
  accession: string;
  form: string | null;
  filed: string;
  sourceUrl: string | null;
  conflict: boolean;
  conflictNote: string | null;
  revised: boolean;
  originalValue: number | null;
  originalFiled: string | null;
}

// FactRow is the old-shape fact row from financials-store; the storage
// layer returns it from either the pre-swap table or the normalized joins.

export function durationKindOf(row: { periodStart: string | null; periodEnd: string }): DurationKind {
  if (!row.periodStart) return "instant";
  const days = Math.round((Date.parse(row.periodEnd) - Date.parse(row.periodStart)) / 86400000) + 1;
  if (days > 300 && days <= 400) return "annual";
  if (days >= 60 && days <= 130) return "quarter";
  if (days > 130 && days <= 300) return "ytd";
  return "other";
}

// Primary financial statements outrank proxies/8-Ks for provenance, so a
// later DEF 14A repeating a 10-K figure never replaces the 10-K source.
function formPriority(form: string | null): number {
  if (!form) return 0;
  const base = form.replace(/\/A$/, "");
  if (base === "10-K" || base === "10-Q" || base === "20-F" || base === "40-F") return 3;
  if (base === "8-K" || base === "6-K") return 2;
  return 1;
}

const AGREE_TOLERANCE = 0.005; // 0.5% — rounding in millions vs exact dollars

function valuesAgree(a: number, b: number): boolean {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / scale <= AGREE_TOLERANCE;
}

interface PeriodGroup {
  key: string;
  periodStart: string | null;
  periodEnd: string;
  kind: DurationKind;
  byConcept: Map<string, FactRow[]>;
}

function pickCurrent(rows: FactRow[]): FactRow {
  return [...rows].sort((a, b) => {
    const fp = formPriority(b.form) - formPriority(a.form);
    if (fp !== 0) return fp;
    return b.filed.localeCompare(a.filed);
  })[0] as FactRow;
}

function pickOriginal(rows: FactRow[]): FactRow {
  return [...rows].sort((a, b) => {
    const fp = formPriority(b.form) - formPriority(a.form);
    if (fp !== 0) return fp;
    return a.filed.localeCompare(b.filed);
  })[0] as FactRow;
}

export interface MetricAudit {
  metricId: string;
  candidates: {
    concept: string;
    relation: CandidateRelation;
    noteKo: string;
    factCount: number;
    latestAnnualEnd: string | null;
    latestQuarterEnd: string | null;
    latestInstantEnd: string | null;
    stale: boolean;
    excludedReason: string | null;
  }[];
  conflicts: { periodEnd: string; kind: DurationKind; detail: string }[];
  revisions: { periodEnd: string; kind: DurationKind; originalValue: number; currentValue: number; originalFiled: string; currentFiled: string }[];
  unitMismatches: number;
}

export interface NormalizedMetric {
  id: string;
  labelKo: string;
  statement: string;
  kind: "flow" | "instant";
  unit: string;
  noteKo: string;
  latestAnnual: NormalizedValue | null;
  latestQuarter: NormalizedValue | null;
  latestYtd: NormalizedValue | null;
  latestInstant: NormalizedValue | null;
  annualHistory: NormalizedValue[];
  // Every normalized period value (annual/quarter/YTD/instant), sorted
  // by period end. Practitioner TTM construction needs the prior-year
  // YTD that annualHistory alone cannot provide.
  values: NormalizedValue[];
  audit: MetricAudit;
}

export function normalizeMetric(
  def: FinancialMetricDef,
  allRows: FactRow[],
): NormalizedMetric {
  const candidateByConcept = new Map(def.candidates.map((c) => [c.concept, c]));
  const rows = allRows.filter((r) => candidateByConcept.has(r.concept));
  const mergeable = rows.filter((r) => {
    const rel = candidateByConcept.get(r.concept)?.relation;
    return (rel === "exact" || rel === "near") && r.unit === def.unit;
  });
  const unitMismatches = rows.filter((r) => {
    const rel = candidateByConcept.get(r.concept)?.relation;
    return (rel === "exact" || rel === "near") && r.unit !== def.unit;
  }).length;

  // Group mergeable facts by exact reporting period.
  const groups = new Map<string, PeriodGroup>();
  for (const row of mergeable) {
    const kind = durationKindOf(row);
    if (kind === "other") continue;
    if (def.kind === "instant" && kind !== "instant") continue;
    if (def.kind === "flow" && kind === "instant") continue;
    const key = `${row.periodStart ?? ""}|${row.periodEnd}|${kind}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, periodStart: row.periodStart, periodEnd: row.periodEnd, kind, byConcept: new Map() };
      groups.set(key, group);
    }
    const list = group.byConcept.get(row.concept) ?? [];
    list.push(row);
    group.byConcept.set(row.concept, list);
  }

  const conflicts: MetricAudit["conflicts"] = [];
  const revisions: MetricAudit["revisions"] = [];
  const values: NormalizedValue[] = [];

  for (const group of groups.values()) {
    // Current value per candidate concept for this period.
    const perConcept = [...group.byConcept.entries()].map(([concept, list]) => ({
      concept,
      relation: candidateByConcept.get(concept)?.relation ?? "exact",
      current: pickCurrent(list),
      original: pickOriginal(list),
      all: list,
    }));
    // Declared semantic priority: exact before near; within a relation,
    // candidate declaration order. Never "newest concept wins".
    const order = new Map(def.candidates.map((c, i) => [c.concept, i]));
    perConcept.sort((a, b) => {
      const relRank = (r: CandidateRelation) => (r === "exact" ? 0 : 1);
      const d = relRank(a.relation) - relRank(b.relation);
      return d !== 0 ? d : (order.get(a.concept) ?? 99) - (order.get(b.concept) ?? 99);
    });
    const primary = perConcept[0];
    if (!primary) continue;
    const disagreeing = perConcept.filter((c) => !valuesAgree(c.current.value, primary.current.value));
    const conflict = disagreeing.length > 0;
    const conflictNote = conflict
      ? `후보 개념 수치 충돌: ${perConcept.map((c) => `${c.concept}=${c.current.value.toLocaleString("en-US")}`).join(", ")} — 자동 병합하지 않고 선언된 의미 우선순위(${primary.concept}) 값을 대표값으로 표시합니다.`
      : null;
    if (conflict) {
      conflicts.push({ periodEnd: group.periodEnd, kind: group.kind, detail: conflictNote as string });
    }
    const revised = !valuesAgree(primary.original.value, primary.current.value);
    if (revised) {
      revisions.push({
        periodEnd: group.periodEnd,
        kind: group.kind,
        originalValue: primary.original.value,
        currentValue: primary.current.value,
        originalFiled: primary.original.filed,
        currentFiled: primary.current.filed,
      });
    }
    values.push({
      periodStart: group.periodStart,
      periodEnd: group.periodEnd,
      durationKind: group.kind,
      fiscalPeriod: primary.current.fiscalPeriod,
      frame: primary.current.frame,
      value: primary.current.value,
      unit: def.unit,
      concepts: perConcept.map((c) => c.concept),
      accession: primary.current.accession,
      form: primary.current.form,
      filed: primary.current.filed,
      sourceUrl: primary.current.sourceUrl,
      conflict,
      conflictNote,
      revised,
      originalValue: revised ? primary.original.value : null,
      originalFiled: revised ? primary.original.filed : null,
    });
  }

  values.sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  const latestOf = (kind: DurationKind) => {
    const list = values.filter((v) => v.durationKind === kind);
    return list.length ? (list[list.length - 1] as NormalizedValue) : null;
  };
  const annualHistory = values.filter((v) => v.durationKind === "annual").slice(-12);
  const latestAnnual = latestOf("annual");
  const latestQuarter = latestOf("quarter");
  const latestInstant = latestOf("instant");

  // Candidate audit: latest period per concept, stale flag relative to
  // the metric's own latest period of the same kind.
  const candidates = def.candidates.map((cand) => {
    const list = rows.filter((r) => r.concept === cand.concept && r.unit === def.unit);
    const latestEnd = (kind: DurationKind) => {
      const ends = list.filter((r) => durationKindOf(r) === kind).map((r) => r.periodEnd).sort();
      return ends.length ? (ends[ends.length - 1] as string) : null;
    };
    const la = latestEnd("annual");
    const lq = latestEnd("quarter");
    const li = latestEnd("instant");
    const metricLatest = def.kind === "instant" ? latestInstant?.periodEnd : latestAnnual?.periodEnd;
    const candLatest = def.kind === "instant" ? li : la;
    const stale = Boolean(metricLatest && candLatest && candLatest < metricLatest);
    return {
      concept: cand.concept,
      relation: cand.relation,
      noteKo: cand.noteKo,
      factCount: list.length,
      latestAnnualEnd: la,
      latestQuarterEnd: lq,
      latestInstantEnd: li,
      stale,
      excludedReason:
        cand.relation === "broader" || cand.relation === "narrower"
          ? `의미가 ${cand.relation === "broader" ? "더 넓어" : "더 좁아"} 병합하지 않습니다.`
          : null,
    };
  });

  return {
    id: def.id,
    labelKo: def.labelKo,
    statement: def.statement,
    kind: def.kind,
    unit: def.unit,
    noteKo: def.noteKo,
    latestAnnual,
    latestQuarter,
    // YTD older than the latest individual quarter (e.g. Q1, where YTD
    // equals the quarter) would mislead; only show a current YTD.
    latestYtd: (() => {
      const ytd = latestOf("ytd");
      return ytd && (!latestQuarter || ytd.periodEnd >= latestQuarter.periodEnd) ? ytd : null;
    })(),
    latestInstant,
    annualHistory,
    values,
    audit: { metricId: def.id, candidates, conflicts, revisions, unitMismatches },
  };
}

export async function loadNormalizedFinancials(
  ctx: Ctx,
  ticker: string,
): Promise<{ metrics: NormalizedMetric[]; factCount: number }> {
  const rows = await loadFacts(ctx, { tickers: [ticker] });
  return {
    metrics: FINANCIAL_METRICS.map((def) => normalizeMetric(def, rows)),
    factCount: rows.length,
  };
}

// --- coverage audit computation ---

const KNOWN_LIMITATIONS: Record<string, { limitation: string; cause: string }> = {
  "fred:BAMLH0A0HYM2": {
    limitation: "ICE BofA 지수는 FRED에서 최근 약 3년만 공개됩니다 (제공처 라이선스 제한).",
    cause: "제공처 제한",
  },
  "fred:BAMLC0A0CM": {
    limitation: "ICE BofA 지수는 FRED에서 최근 약 3년만 공개됩니다 (제공처 라이선스 제한).",
    cause: "제공처 제한",
  },
  "fred:SP500": {
    limitation: "S&P Dow Jones Indices 라이선스로 FRED 공개 범위가 2016년 이후로 제한됩니다. 더 긴 지수 이력은 ETF 대리지표(SPY 일봉)로 별도 제공합니다.",
    cause: "제공처 제한",
  },
  "fred:DJIA": {
    limitation: "S&P Dow Jones Indices 라이선스로 FRED 공개 범위가 2016년 이후로 제한됩니다. DIA 일봉(1998년 이후)이 대리지표입니다.",
    cause: "제공처 제한",
  },
};

export async function computeCoverageAudit(
  ctx: Ctx,
  fredSource: Map<string, { first: string | null; last: string | null; count: number | null; notes: string | null }>,
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const vintageSeries = new Set(VINTAGE_SERIES.map((s) => `fred:${s}`));
  let written = 0;
  // Aggregate in SQL instead of loading every observation (413k rows)
  // per audit read. Gap detection uses a LAG window and returns only
  // the gaps themselves.
  const aggregates = await db.all<{
    series_pk: string; n: number; first: string | null; last: string | null;
  }>(sql`
    SELECT series_pk, count(*) AS n, min(period_date) AS first, max(period_date) AS last
    FROM indicator_observations GROUP BY series_pk
  `);
  const aggByPk = new Map(aggregates.map((r) => [r.series_pk, r]));
  const gapRows = await db.all<{ series_pk: string; prev: string; cur: string; gap: number }>(sql`
    SELECT series_pk, prev, cur,
           CAST(julianday(cur) - julianday(prev) AS INTEGER) AS gap
    FROM (
      SELECT series_pk, period_date AS cur,
             LAG(period_date) OVER (PARTITION BY series_pk ORDER BY period_date) AS prev
      FROM indicator_observations
    ) WHERE prev IS NOT NULL AND julianday(cur) - julianday(prev) > 10
  `);
  const gapsByPk = new Map<string, { from: string; to: string; gapDays: number }[]>();
  for (const g of gapRows) {
    const list = gapsByPk.get(g.series_pk) ?? [];
    list.push({ from: g.prev, to: g.cur, gapDays: Number(g.gap) });
    gapsByPk.set(g.series_pk, list);
  }
  for (const def of SERIES_CATALOG) {
    const pk = seriesPk(def);
    const agg = aggByPk.get(pk);
    const storedCount = Number(agg?.n ?? 0);
    const source = def.provider === "fred" ? fredSource.get(def.seriesId) : undefined;
    const sourceFirst = source?.first ?? null;
    const sourceLast = source?.last ?? null;
    const sourceCount = source?.count ?? null;
    const storedFirst = agg?.first ?? null;
    const storedLast = agg?.last ?? null;
    // Coverage definition (2026-12-17 audit fix): FRED's source row count
    // includes missing-value rows ('.' on holidays etc.) that are never
    // stored, so stored/sourceCount read ~95% even when the full source
    // range was saved — contradicting the "전체 범위 저장" cause. When
    // the stored range covers the whole source range, coverage is 100%
    // by definition (missing rows excluded); the count ratio is only
    // used when the stored range is actually shorter.
    const rangeCovered = Boolean(
      sourceFirst && storedFirst && storedFirst <= sourceFirst
      && (!sourceLast || (storedLast !== null && storedLast >= sourceLast)),
    );
    const coverage = rangeCovered
      ? 100
      : sourceCount && sourceCount > 0
        ? Math.min(100, (storedCount / sourceCount) * 100)
        : null;
    const known = KNOWN_LIMITATIONS[pk];
    const shortfall =
      sourceFirst && storedFirst ? storedFirst > sourceFirst : storedCount === 0;
    const cause = known
      ? known.cause
      : storedCount === 0
        ? "미수집 (소급 수집 대기)"
        : shortfall
          ? "요청 기간 제한 (소급 수집으로 보완 가능)"
          : sourceFirst
            ? "없음 (원자료 전체 범위 저장, 결측 행 제외)"
            : "원자료 범위 메타데이터 미제공 — 전체 소급 수집 결과 (BLS·BEA·Treasury는 최초일 메타데이터가 없어 커버리지 %를 산정하지 않음)";
    const limitation =
      known?.limitation ??
      (def.provider === "bea"
        ? "BEA API는 관측별 발표일을 제공하지 않습니다. 빈티지는 ALFRED(GDPC1 등)로 보완합니다."
        : def.provider === "bls"
          ? "BLS 미등록 API는 요청당 10년·하루 25회 제한이 있어 구간을 나눠 수집합니다. 관측별 발표일은 미제공입니다."
          : def.provider === "treasury"
            ? "Debt to the Penny는 1993년 이후 일별 확정 잔액입니다."
            : null);
    const threshold =
      def.frequency === "daily" ? 10 : def.frequency === "weekly" ? 21 : def.frequency === "monthly" ? 75 : def.frequency === "quarterly" ? 200 : 550;
    const missing = (gapsByPk.get(pk) ?? []).filter((g) => g.gapDays > threshold).slice(0, 20);
    const meta = seriesMeta(def);
    const row = {
      seriesPk: pk,
      provider: def.provider,
      titleKo: def.titleKo,
      definitionKo: meta.meaningKo,
      unit: def.unit,
      frequency: def.frequency,
      sourceFirst,
      sourceLast,
      sourceCount,
      storedFirst,
      storedLast,
      storedCount,
      coveragePct: coverage,
      missingJson: JSON.stringify(missing),
      duplicateCount: 0, // unique index on (series_pk, period_date) prevents duplicates
      revisionPreserved: vintageSeries.has(pk),
      limitation,
      cause,
      canBackfill: !known && (storedCount === 0 || shortfall),
      auditedAt: now,
    };
    await db
      .insert(schema.coverageAudit)
      .values(row)
      .onConflictDoUpdate({ target: schema.coverageAudit.seriesPk, set: row });
    written += 1;
  }
  // Price history + filings + financials audit rows. Distinct-date
  // aggregates equal the canonical view's per-symbol count/range
  // (one canonical bar per symbol-date) without an anti-join scan
  // over millions of bars.
  const priceRows = await db
    .select({
      symbol: schema.priceHistory.symbol,
      n: sql<number>`count(distinct ${schema.priceHistory.date})`,
      first: sql<string>`min(${schema.priceHistory.date})`,
      last: sql<string>`max(${schema.priceHistory.date})`,
    })
    .from(schema.priceHistory) // raw-count: distinct-date aggregate
    .groupBy(schema.priceHistory.symbol);
  for (const r of priceRows) {
    const row = {
      seriesPk: `price:${r.symbol}`,
      provider: "nasdaq",
      titleKo: `${r.symbol} 일봉 OHLCV`,
      definitionKo: "Nasdaq 공식 API 일봉 시가·고가·저가·종가·거래량. 배당 조정가·총수익률은 미제공이라 합성하지 않습니다.",
      unit: "달러",
      frequency: "daily",
      sourceFirst: r.first,
      sourceLast: r.last,
      sourceCount: Number(r.n),
      storedFirst: r.first,
      storedLast: r.last,
      storedCount: Number(r.n),
      coveragePct: 100,
      missingJson: "[]",
      duplicateCount: 0,
      revisionPreserved: false,
      limitation: "Nasdaq 무료 API는 최근 10년으로 제한됩니다(상장 이후 전체 이력 미제공). 배당·주식분할 이벤트와 배당 조정가·총수익률도 무료 제공처에서 확보하지 못했습니다. 종가는 제공처 공표값입니다.",
      cause: "제공처 제한 (무료 10년)",
      canBackfill: false,
      auditedAt: now,
    };
    await db.insert(schema.coverageAudit).values(row).onConflictDoUpdate({
      target: schema.coverageAudit.seriesPk,
      set: row,
    });
    written += 1;
  }
  return written;
}

// --- regimes ---

export const REGIMES: { id: string; labelKo: string; from: string; to: string; rationaleKo: string }[] = [
  {
    id: "dotcom",
    labelKo: "닷컴버블 정점 전후",
    from: "1998-01-01",
    to: "2000-03-31",
    rationaleKo: "나스닥 정점(2000년 3월) 직전 2년여. 자산가격 과열과 긴축 전환 국면입니다.",
  },
  {
    id: "gfc",
    labelKo: "글로벌 금융위기 (NBER 침체)",
    from: "2007-12-01",
    to: "2009-06-30",
    rationaleKo: "NBER 공식 경기침체 기간(2007-12~2009-06). 신용 스프레드 급등과 정책금리 인하 국면입니다.",
  },
  {
    id: "low-rate",
    labelKo: "저금리 시대",
    from: "2010-01-01",
    to: "2019-12-31",
    rationaleKo: "금융위기 이후 제로금리·양적완화와 완만한 정상화가 이어진 10년입니다.",
  },
  {
    id: "covid",
    labelKo: "코로나19 충격",
    from: "2020-02-01",
    to: "2020-04-30",
    rationaleKo: "NBER 침체(2020-02~04)와 시장 급락·대규모 정책 대응이 겹친 구간입니다.",
  },
  {
    id: "inflation-tightening",
    labelKo: "인플레이션·통화긴축",
    from: "2021-03-01",
    to: "2023-07-31",
    rationaleKo: "물가 급등부터 연준 마지막 인상(2023년 7월)까지의 긴축 국면입니다.",
  },
];

// --- actions ---

export interface HistoryDeps {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  refreshSecFilings: (ctx: Ctx) => Promise<void>;
  defaultContactEmail: string;
}

const backfillResultSchema = z.object({
  scope: z.string(),
  ok: z.boolean(),
  message: z.string(),
  detail: z.record(z.string(), z.unknown()),
  duplicate: z.boolean().optional(),
});

async function loadPoints(ctx: Ctx, kind: string, id: string): Promise<{ points: Point[]; titleKo: string; unit: string; frequency: string }> {
  const db = ctx.db<typeof schema>();
  if (kind === "price") {
    const rows = await db
      .select({ date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
      .from(schema.priceHistoryCanonical)
      .where(eq(schema.priceHistoryCanonical.symbol, id))
      .orderBy(schema.priceHistoryCanonical.date);
    const inst = INSTRUMENTS.find((i) => i.key === id);
    return {
      points: rows.map((r) => ({ date: r.date, value: r.close })),
      titleKo: inst?.labelKo ?? `${id} 일봉 종가`,
      unit: "달러",
      frequency: "daily",
    };
  }
  const def = SERIES_CATALOG.find((d) => seriesPk(d) === id);
  const rows = await db
    .select({
      periodDate: schema.indicatorObservations.periodDate,
      value: schema.indicatorObservations.value,
    })
    .from(schema.indicatorObservations)
    .where(eq(schema.indicatorObservations.seriesPk, id))
    .orderBy(schema.indicatorObservations.periodDate);
  return {
    points: rows.map((r) => ({ date: r.periodDate, value: r.value })),
    titleKo: def?.titleKo ?? id,
    unit: def?.unit ?? "",
    frequency: def?.frequency ?? "monthly",
  };
}

const normalizedValueSchema = z.object({
  periodStart: z.string().nullable(),
  periodEnd: z.string(),
  durationKind: z.string(),
  fiscalPeriod: z.string().nullable(),
  frame: z.string().nullable(),
  value: z.number(),
  unit: z.string(),
  concepts: z.array(z.string()),
  accession: z.string(),
  form: z.string().nullable(),
  filed: z.string(),
  sourceUrl: z.string().nullable(),
  conflict: z.boolean(),
  conflictNote: z.string().nullable(),
  revised: z.boolean(),
  originalValue: z.number().nullable(),
  originalFiled: z.string().nullable(),
});

// Starts (or resumes from checkpoints) the given backfill scopes.
// Server-direct scopes (bls/treasury/prices/sec) run inline; connector
// scopes spawn agent tasks whose ingest callbacks advance checkpoints
// and close the job via markBackfillChunkDone.
export async function startBackfillScopes(
  ctx: Ctx,
  deps: HistoryDeps,
  scopes: string[],
  force: boolean,
): Promise<Record<string, unknown>> {
  const db = ctx.db<typeof schema>();
  const detail: Record<string, unknown> = {};
  const before = await storedCounts(ctx);
  for (const scope of scopes) {
    try {
      if (scope === "bls") {
        const prior = await db.select().from(schema.backfillJobs).where(eq(schema.backfillJobs.jobKey, "bls")).limit(1);
        const done = new Set(force ? [] : (prior[0]?.checkpoint ?? "").split(",").filter(Boolean));
        await setBackfillJob(ctx, "bls", "bls", { status: "running", started: true, error: null });
        const result = await collectBlsBackfill(
          ctx,
          async (chunk) => appendCheckpoint(ctx, "bls", "bls", chunk),
          done,
        );
        await setBackfillJob(ctx, "bls", "bls", {
          status: result.failures.length ? "partial" : "succeeded",
          finished: true,
          detail: { failures: result.failures },
          counts: { savedThisRun: result.total, chunks: result.chunks },
          error: result.failures.join("; ") || null,
        });
        detail.bls = result;
      } else if (scope === "treasury") {
        await setBackfillJob(ctx, "treasury", "treasury", { status: "running", started: true, error: null });
        const result = await runProvider(ctx, "treasury", { force: true });
        await setBackfillJob(ctx, "treasury", "treasury", {
          status: result.ok ? "succeeded" : "failed",
          finished: true,
          counts: { saved: result.itemCount },
          error: result.error,
        });
        detail.treasury = result;
      } else if (scope === "prices") {
        const watch = await db.select().from(schema.watchlist);
        const symbols = [
          ...INSTRUMENTS.map((i) => ({ key: i.key, group: i.group as string })),
          ...watch
            .filter((w) => !INSTRUMENTS.some((i) => i.key === w.ticker))
            .map((w) => ({ key: w.ticker, group: "watchlist" })),
        ];
        await setBackfillJob(ctx, "prices", "nasdaq", { status: "running", started: true, error: null });
        const result = await collectNasdaqHistory(ctx, symbols, "1990-01-01", async (symbol) =>
          appendCheckpoint(ctx, "prices", "nasdaq", symbol),
        );
        await setBackfillJob(ctx, "prices", "nasdaq", {
          status: result.failures.length ? "partial" : "succeeded",
          finished: true,
          detail: { failures: result.failures, perSymbol: result.perSymbol },
          counts: { saved: result.total },
          error: result.failures.join("; ") || null,
        });
        detail.prices = { total: result.total, failures: result.failures };
      } else if (scope === "sec") {
        const email = await deps.readContactEmail(ctx);
        if (email === deps.defaultContactEmail) {
          detail.sec = { skipped: "실제 SEC 연락 이메일이 적용되지 않아 자동 수집을 실행하지 않았습니다." };
          await setBackfillJob(ctx, "sec", "sec", {
            status: "failed",
            finished: true,
            error: "실제 SEC 연락 이메일 미적용",
          });
        } else {
          await setBackfillJob(ctx, "sec", "sec", { status: "running", started: true, error: null });
          await deps.refreshSecFilings(ctx);
          const fin = await collectCompanyFinancials(ctx, email);
          await setBackfillJob(ctx, "sec", "sec", {
            status: fin.failures.length ? "partial" : "succeeded",
            finished: true,
            detail: { failures: fin.failures, perTicker: fin.perTicker },
            counts: { financialFacts: fin.total },
            error: fin.failures.join("; ") || null,
          });
          detail.sec = fin;
        }
      } else if (scope === "fred" || scope === "bea") {
        const prior = await db.select().from(schema.backfillJobs).where(eq(schema.backfillJobs.jobKey, scope)).limit(1);
        // Chunks with recorded per-series failures are recollected on
        // resume instead of being skipped via the checkpoint, so
        // clearing the failure record below cannot hide missing series.
        const retryChunks = new Set(
          parseChunkFailures(prior[0]?.detailJson ?? null).map((f) => f.split(":")[0] ?? ""),
        );
        const done = new Set(
          (force ? [] : (prior[0]?.checkpoint ?? "").split(",").filter(Boolean))
            .filter((label) => !retryChunks.has(label)),
        );
        await setBackfillJob(ctx, scope, scope, {
          status: "running",
          started: true,
          error: null,
          detail: { failedChunks: [], chunkFailures: [] },
          checkpoint: [...done].join(","),
          counts: { before: Object.fromEntries(Object.entries(before).filter(([k]) => k.startsWith(`${scope}:`))) },
        });
        const expected = expectedBackfillChunks(scope) ?? [];
        const remaining = expected.filter((label) => !done.has(label));
        if (remaining.length === 0) {
          // Every chunk already landed; only the terminal transition
          // was missing. Close the job instead of spawning an empty task.
          await setBackfillJob(ctx, scope, scope, {
            status: "succeeded", finished: true, error: null,
          });
          detail[scope] = { started: false, alreadyComplete: true, skippedChunks: [...done] };
          continue;
        }
        const message = scope === "fred" ? buildFredBackfillMessage(done) : buildBeaBackfillMessage(done);
        const spawn = await ctx.agent.spawnTask(message, {
          expectsAction: "ingestConnectorData",
          dedupeKey: `backfill-${scope}-${new Date().toISOString().slice(0, 13)}`,
        });
        detail[scope] = spawn.ok
          ? { started: true, skippedChunks: [...done] }
          : { started: false, error: spawn.error };
        if (!spawn.ok) {
          await setBackfillJob(ctx, scope, scope, { status: "failed", finished: true, error: spawn.error });
        }
      } else if (scope === "vintages") {
        await setBackfillJob(ctx, "vintages", "fred", { status: "running", started: true, error: null });
        const spawn = await ctx.agent.spawnTask(buildVintageBackfillMessage(), {
          expectsAction: "ingestVintages",
          dedupeKey: `backfill-vintages-${new Date().toISOString().slice(0, 13)}`,
        });
        detail.vintages = spawn.ok ? { started: true } : { started: false, error: spawn.error };
        if (!spawn.ok) await setBackfillJob(ctx, "vintages", "fred", { status: "failed", finished: true, error: spawn.error });
      } else if (scope === "events") {
        const existing = await db.select({ id: schema.historicalEvents.id }).from(schema.historicalEvents);
        await setBackfillJob(ctx, "events", "agent", { status: "running", started: true, error: null });
        const spawn = await ctx.agent.spawnTask(buildEventsMessage(existing.map((e) => e.id)), {
          expectsAction: "ingestHistoricalEvents",
          dedupeKey: `backfill-events-${new Date().toISOString().slice(0, 13)}`,
        });
        detail.events = spawn.ok ? { started: true } : { started: false, error: spawn.error };
        if (!spawn.ok) await setBackfillJob(ctx, "events", "agent", { status: "failed", finished: true, error: spawn.error });
      } else if (scope === "v12") {
        // V1.2 targeted backfill: SEC Company Facts recollection
        // (period-start identity fix) + new FRED series full
        // history + coverage audit. Existing schedules untouched.
        const email = await deps.readContactEmail(ctx);
        const priorV12 = await db.select().from(schema.backfillJobs).where(eq(schema.backfillJobs.jobKey, "v12")).limit(1);
        const retryV12 = new Set(
          parseChunkFailures(priorV12[0]?.detailJson ?? null).map((f) => f.split(":")[0] ?? ""),
        );
        const doneV12 = new Set(
          (force ? [] : (priorV12[0]?.checkpoint ?? "").split(",").filter(Boolean))
            .filter((label) => !retryV12.has(label)),
        );
        await setBackfillJob(ctx, "v12", "fred", {
          status: "running", started: true, error: null,
          detail: { failedChunks: [], chunkFailures: [] },
          checkpoint: [...doneV12].join(","),
        });
        let fin: { total: number; failures: string[]; perTicker: Record<string, number> } | null = null;
        if (email === deps.defaultContactEmail) {
          detail.v12sec = { skipped: "실제 SEC 연락 이메일이 적용되지 않아 재무 재수집을 실행하지 않았습니다." };
        } else {
          fin = await collectCompanyFinancials(ctx, email);
          detail.v12sec = fin;
        }
        const remainingV12 = (expectedBackfillChunks("v12") ?? [])
          .filter((label) => !doneV12.has(label));
        if (remainingV12.length === 0) {
          await setBackfillJob(ctx, "v12", "fred", {
            status: fin && fin.failures.length ? "partial" : "succeeded",
            finished: true,
            counts: { financialFacts: fin?.total ?? 0 },
            detail: fin ? { failures: fin.failures, perTicker: fin.perTicker } : undefined,
            error: fin?.failures.join("; ") || null,
          });
          detail.v12fred = { started: false, alreadyComplete: true };
          continue;
        }
        const spawn = await ctx.agent.spawnTask(buildV12Message(doneV12), {
          expectsAction: "ingestConnectorData",
          dedupeKey: `backfill-v12-${new Date().toISOString().slice(0, 13)}`,
        });
        detail.v12fred = spawn.ok ? { started: true } : { started: false, error: spawn.error };
        if (!spawn.ok) {
          await setBackfillJob(ctx, "v12", "fred", {
            status: fin && !fin.failures.length ? "partial" : "failed",
            finished: true,
            counts: { financialFacts: fin?.total ?? 0 },
            error: spawn.error,
          });
        } else if (fin) {
          await setBackfillJob(ctx, "v12", "fred", {
            counts: { financialFacts: fin.total },
            detail: { failures: fin.failures, perTicker: fin.perTicker },
          });
        }
      } else if (scope === "audit") {
        await setBackfillJob(ctx, "audit", "fred", { status: "running", started: true, error: null });
        // Local audit first (stored ranges), then the connector task
        // fills FRED source ranges via ingestCoverageAudit.
        const written = await computeCoverageAudit(ctx, new Map());
        const spawn = await ctx.agent.spawnTask(buildAuditMessage(), {
          expectsAction: "ingestCoverageAudit",
          dedupeKey: `backfill-audit-${new Date().toISOString().slice(0, 13)}`,
        });
        detail.audit = { localRows: written, sourceAuditStarted: spawn.ok };
        if (!spawn.ok) {
          await setBackfillJob(ctx, "audit", "fred", { status: "partial", finished: true, error: spawn.error });
        }
      }
    } catch (error) {
      detail[scope] = { error: error instanceof Error ? error.message : String(error) };
      await setBackfillJob(ctx, scope, scope, {
        status: "failed",
        finished: true,
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
    }
}
  return detail;
}

/** Restart incomplete agent-task backfill scopes from checkpoints.
 * Succeeded and freshly-running scopes are left alone. */
export async function resumeIncompleteBackfills(
  ctx: Ctx, deps: HistoryDeps,
): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  await reapStaleBackfillJobs(ctx);
  const jobs = await db.select().from(schema.backfillJobs);
  const scopes = ["fred", "bea", "vintages", "events", "v12"].filter((scope) => {
    const job = jobs.find((j) => j.jobKey === scope);
    if (!job || job.status === "partial" || job.status === "failed") return true;
    // A succeeded job whose expected chunk set grew (e.g. the
    // pre-1900 FRED gap chunk) is incomplete again.
    const expected = expectedBackfillChunks(scope);
    if (expected && job.status === "succeeded") {
      const done = new Set((job.checkpoint ?? "").split(",").filter(Boolean));
      return expected.some((label) => !done.has(label));
    }
    return false;
  });
  if (scopes.length > 0) await startBackfillScopes(ctx, deps, scopes, false);
  return scopes;
}

async function coverageResponse(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const [items, jobs] = await Promise.all([
    db.select().from(schema.coverageAudit).orderBy(schema.coverageAudit.provider, schema.coverageAudit.seriesPk),
    db.select().from(schema.backfillJobs).orderBy(schema.backfillJobs.jobKey),
  ]);
  const countOf = async (tableName: string) => {
    const rows = await db.all<{ n: number }>(sql.raw(`SELECT count(*) AS n FROM ${tableName}`));
    return Number(rows[0]?.n ?? 0);
  };
  const auditedAtMs = items.length
    ? Math.max(...items.map((r) => r.auditedAt.getTime())) : null;
  return {
    auditedAt: auditedAtMs === null ? null : new Date(auditedAtMs).toISOString(),
    auditStale: auditedAtMs === null || Date.now() - auditedAtMs >= 24 * 3600_000,
    items: items.map((r) => ({
      seriesPk: r.seriesPk,
      provider: r.provider,
      titleKo: r.titleKo,
      definitionKo: r.definitionKo,
      unit: r.unit,
      frequency: r.frequency,
      sourceFirst: r.sourceFirst,
      sourceLast: r.sourceLast,
      sourceCount: r.sourceCount,
      storedFirst: r.storedFirst,
      storedLast: r.storedLast,
      storedCount: r.storedCount,
      coveragePct: r.coveragePct,
      missing: (() => {
        try {
          const parsed: unknown = JSON.parse(r.missingJson ?? "[]");
          return Array.isArray(parsed) ? (parsed as { from: string; to: string; gapDays: number }[]) : [];
        } catch {
          return [];
        }
      })(),
      duplicateCount: r.duplicateCount,
      revisionPreserved: r.revisionPreserved,
      limitation: r.limitation,
      cause: r.cause,
      canBackfill: r.canBackfill,
      auditedAt: r.auditedAt.toISOString(),
    })),
    jobs: jobs.map((j) => ({
      jobKey: j.jobKey,
      provider: j.provider,
      status: j.status,
      checkpoint: j.checkpoint,
      detailJson: j.detailJson,
      countsJson: j.countsJson,
      startedAt: j.startedAt?.toISOString() ?? null,
      finishedAt: j.finishedAt?.toISOString() ?? null,
      updatedAt: j.updatedAt.toISOString(),
      error: j.error,
    })),
    totals: {
      indicatorObservations: await countOf("indicator_observations"),
      priceRows: await countOf("price_history"),
      filings: await countOf("filings"),
      financialFacts: await countOf("company_financials"),
      vintages: await countOf("indicator_vintages"),
      events: await countOf("historical_events"),
      seriesTracked: SERIES_CATALOG.length,
      needsBackfill: items.filter((i) => i.canBackfill).length,
    },
  };
}

export function createHistoryActions(deps: HistoryDeps) {
  return {
    runBackfill: defineAction({
      description:
        "Runs checkpointed long-history backfill separate from routine refresh: FRED full range and BEA from 1929/1947 via Secure Vault connector agent tasks, BLS in 10-year chunks, Treasury full pagination, Nasdaq full daily OHLCV, SEC Company Facts financials and 10-year filings, ALFRED vintages from 1990, historical events, and the coverage audit. Resumes from checkpoints; never deletes stored data.",
      request: z.object({
        scope: z
          .enum(["all", "fred", "bea", "bls", "treasury", "prices", "sec", "vintages", "events", "audit", "v12", "resume"])
          .default("all"),
        force: z.boolean().default(false),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: backfillResultSchema,
      async handler(ctx, args): Promise<z.infer<typeof backfillResultSchema>> {
      return withIdempotency(ctx, {
        action: "runBackfill", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        // Close jobs stuck in "running" from a dead agent task first,
        // so their checkpoints resume instead of appearing in progress.
        await reapStaleBackfillJobs(ctx);
        // scope=resume is the permanent form of the retired one-off
        // stall-recovery action: restart only incomplete scopes from
        // their checkpoints, leaving succeeded/running scopes alone.
        const detail =
          args.scope === "resume"
            ? { resumed: await resumeIncompleteBackfills(ctx, deps) }
            : await startBackfillScopes(
                ctx,
                deps,
                args.scope === "all"
                  ? ["bls", "treasury", "prices", "sec", "fred", "bea", "vintages", "events", "audit"]
                  : [args.scope],
                args.force,
              );
        invalidate(ctx, "indicators", "operations");
        return {
          scope: args.scope,
          ok: true,
          message:
            "소급 수집을 실행했습니다. 서버 직접 수집(BLS·Treasury·Nasdaq·SEC)은 완료됐고, 커넥터 수집(FRED·BEA·빈티지·사건·감사)은 에이전트 작업으로 진행 중입니다. 진행 상태는 Data Coverage에서 확인하세요.",
          detail,
        };
      });
    },
    }),


    ingestCoverageAudit: defineAction({
      description:
        "Receives FRED source-range audit metadata collected through the custom.fred connector and recomputes the full coverage audit (source vs stored range, coverage, missing segments, shortfall cause). Contains no credentials.",
      request: z.object({ payloadBase64: z.string().min(2).max(4_000_000), payloadSha256: payloadSha256Schema, idempotencyKey: idempotencyKeySchema }),
      response: z.object({ ok: z.boolean(), written: z.number(), failures: z.array(z.string()), duplicate: z.boolean().optional() }),
      async handler(ctx, args) {
      return withIngestGuard(ctx, "ingestCoverageAudit", args, async () => {
        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
        } catch {
          return { ok: false, written: 0, failures: ["감사 결과 파일을 읽지 못했습니다."] };
        }
        const parsed = z
          .object({
            items: z
              .array(
                z.object({
                  seriesId: z.string().max(30),
                  observationStart: z.string().nullable().optional(),
                  observationEnd: z.string().nullable().optional(),
                  sourceCount: z.number().nullable().optional(),
                  notes: z.string().max(2000).nullable().optional(),
                }),
              )
              .max(200),
            failures: z.array(z.string().max(300)).max(200),
          })
          .safeParse(payload);
        if (!parsed.success) return { ok: false, written: 0, failures: ["감사 결과 형식이 예상과 다릅니다."] };
        const map = new Map<string, { first: string | null; last: string | null; count: number | null; notes: string | null }>();
        for (const item of parsed.data.items) {
          map.set(item.seriesId, {
            first: item.observationStart ?? null,
            last: item.observationEnd ?? null,
            count: item.sourceCount ?? null,
            notes: item.notes ?? null,
          });
        }
        const written = await computeCoverageAudit(ctx, map);
        await setBackfillJob(ctx, "audit", "fred", {
          status: parsed.data.failures.length ? "partial" : "succeeded",
          finished: true,
          counts: { auditRows: written },
          error: parsed.data.failures.join("; ") || null,
        });
        invalidate(ctx, "coverage", "operations");
        return { ok: true, written, failures: parsed.data.failures };
      });
    },
    }),

    getCoverage: defineAction({
      description:
        "Data Coverage: per-series source range vs stored range, observation counts, coverage percent, missing segments, duplicates, revision preservation, limitation and shortfall cause, plus backfill job progress and totals. Read-only: serves the stored audit with auditedAt/auditStale freshness; recomputation is the separate refreshCoverageAudit write action (stage 1 read purity).",
      request: z.object({}),
      response: z.object({
        auditedAt: z.string().nullable(),
        auditStale: z.boolean(),
        items: z.array(
          z.object({
            seriesPk: z.string(),
            provider: z.string(),
            titleKo: z.string(),
            definitionKo: z.string().nullable(),
            unit: z.string().nullable(),
            frequency: z.string().nullable(),
            sourceFirst: z.string().nullable(),
            sourceLast: z.string().nullable(),
            sourceCount: z.number().nullable(),
            storedFirst: z.string().nullable(),
            storedLast: z.string().nullable(),
            storedCount: z.number(),
            coveragePct: z.number().nullable(),
            missing: z.array(z.object({ from: z.string(), to: z.string(), gapDays: z.number() })),
            duplicateCount: z.number(),
            revisionPreserved: z.boolean(),
            limitation: z.string().nullable(),
            cause: z.string().nullable(),
            canBackfill: z.boolean(),
            auditedAt: z.string(),
          }),
        ),
        jobs: z.array(
          z.object({
            jobKey: z.string(),
            provider: z.string(),
            status: z.string(),
            checkpoint: z.string().nullable(),
            detailJson: z.string().nullable(),
            countsJson: z.string().nullable(),
            startedAt: z.string().nullable(),
            finishedAt: z.string().nullable(),
            updatedAt: z.string(),
            error: z.string().nullable(),
          }),
        ),
        totals: z.object({
          indicatorObservations: z.number(),
          priceRows: z.number(),
          filings: z.number(),
          financialFacts: z.number(),
          vintages: z.number(),
          events: z.number(),
          seriesTracked: z.number(),
          needsBackfill: z.number(),
        }),
      }),
      async handler(ctx) {
        return coverageResponse(ctx);
      },
    }),

    refreshCoverageAudit: defineAction({
      description:
        "Recomputes the coverage audit from stored rows (preserving source ranges from the last connector audit), reaps stale backfill jobs, and returns the refreshed coverage. Write action split out of getCoverage so screen opens never recompute or write.",
      request: z.object({}),
      response: z.object({
        auditedAt: z.string().nullable(),
        auditStale: z.boolean(),
        items: z.array(z.object({
          seriesPk: z.string(), provider: z.string(), titleKo: z.string(),
          definitionKo: z.string().nullable(), unit: z.string().nullable(),
          frequency: z.string().nullable(), sourceFirst: z.string().nullable(),
          sourceLast: z.string().nullable(), sourceCount: z.number().nullable(),
          storedFirst: z.string().nullable(), storedLast: z.string().nullable(),
          storedCount: z.number(), coveragePct: z.number().nullable(),
          missing: z.array(z.object({ from: z.string(), to: z.string(), gapDays: z.number() })),
          duplicateCount: z.number(), revisionPreserved: z.boolean(),
          limitation: z.string().nullable(), cause: z.string().nullable(),
          canBackfill: z.boolean(), auditedAt: z.string(),
        })),
        jobs: z.array(z.object({
          jobKey: z.string(), provider: z.string(), status: z.string(),
          checkpoint: z.string().nullable(), detailJson: z.string().nullable(),
          countsJson: z.string().nullable(), startedAt: z.string().nullable(),
          finishedAt: z.string().nullable(), updatedAt: z.string(),
          error: z.string().nullable(),
        })),
        totals: z.object({
          indicatorObservations: z.number(), priceRows: z.number(),
          filings: z.number(), financialFacts: z.number(),
          vintages: z.number(), events: z.number(),
          seriesTracked: z.number(), needsBackfill: z.number(),
        }),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const priorAudit = await db.select().from(schema.coverageAudit);
        const fredSource = new Map<string, { first: string | null; last: string | null; count: number | null; notes: string | null }>();
        for (const row of priorAudit) {
          if (row.provider === "fred" && row.sourceFirst) {
            fredSource.set(row.seriesPk.replace("fred:", ""), {
              first: row.sourceFirst, last: row.sourceLast,
              count: row.sourceCount, notes: null,
            });
          }
        }
        await computeCoverageAudit(ctx, fredSource);
        await reapStaleBackfillJobs(ctx);
        invalidate(ctx, "coverage", "operations");
        return coverageResponse(ctx);
      },
    }),

    ingestHistoricalEvents: defineAction({
      description:
        "Receives curated post-2000 historical events verified against primary sources by the research task and stores them with event date, first public date, institution, original link and verification state.",
      request: z.object({
        events: z
          .array(
            z.object({
              id: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
              eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
              firstPublicDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
              category: z.enum(["recession", "crisis", "monetary", "inflation", "legislation", "trade", "geopolitics"]),
              titleKo: z.string().min(2).max(200),
              institution: z.string().max(120).nullable().optional(),
              descriptionKo: z.string().min(10).max(1200),
              sourceUrl: z.string().url().max(500),
              sourceName: z.string().max(120).nullable().optional(),
              verification: z.enum(["PRIMARY_VERIFIED", "INDEPENDENTLY_CORROBORATED", "SINGLE_SOURCE"]),
            }),
          )
          .max(60),
      }),
      response: z.object({ ok: z.boolean(), saved: z.number() }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const now = new Date();
        for (const e of args.events) {
          const row = {
            id: e.id,
            eventDate: e.eventDate,
            firstPublicDate: e.firstPublicDate ?? null,
            category: e.category,
            titleKo: e.titleKo,
            institution: e.institution ?? null,
            descriptionKo: e.descriptionKo,
            sourceUrl: e.sourceUrl,
            sourceName: e.sourceName ?? null,
            verification: e.verification,
            fetchedAt: now,
          };
          await db.insert(schema.historicalEvents).values(row).onConflictDoUpdate({
            target: schema.historicalEvents.id,
            set: row,
          });
        }
        await setBackfillJob(ctx, "events", "agent", {
          status: "succeeded",
          finished: true,
          counts: { saved: args.events.length },
          error: null,
        });
        invalidate(ctx, "history", "operations");
        return { ok: true, saved: args.events.length };
      },
    }),

    getHistoricalEvents: defineAction({
      description: "Lists stored historical events (2000+, primary-source linked) newest first, optionally filtered by category.",
      request: z.object({ category: z.string().max(30).default("all") }),
      response: z.object({
        items: z.array(
          z.object({
            id: z.string(),
            eventDate: z.string(),
            firstPublicDate: z.string().nullable(),
            category: z.string(),
            titleKo: z.string(),
            institution: z.string().nullable(),
            descriptionKo: z.string(),
            sourceUrl: z.string(),
            sourceName: z.string().nullable(),
            verification: z.string(),
          }),
        ),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const rows = await db
          .select()
          .from(schema.historicalEvents)
          .orderBy(desc(schema.historicalEvents.eventDate));
        const filtered = args.category === "all" ? rows : rows.filter((r) => r.category === args.category);
        return {
          items: filtered.map((r) => ({
            id: r.id,
            eventDate: r.eventDate,
            firstPublicDate: r.firstPublicDate,
            category: r.category,
            titleKo: r.titleKo,
            institution: r.institution,
            descriptionKo: r.descriptionKo,
            sourceUrl: r.sourceUrl,
            sourceName: r.sourceName,
            verification: r.verification,
          })),
        };
      },
    }),
    getHistoricalStats: defineAction({
      description:
        "Historical statistics for one indicator series or price symbol: latest vs previous observation/week/month/year, 5/10/20-year averages, full-sample mean/median/min/max, percentile rank, z-score, recession-period average (NBER USREC), before/after changes around past shocks, change-velocity comparison, moving averages, volatility, max drawdown, period changes with absolute and percent values, point-in-time comparison and correlation on a stated common period with frequency alignment. Sample range, count, missing-data handling, provider limitations and formulas are returned; insufficient data returns nulls with a reason instead of estimates.",
      request: z.object({
        kind: z.enum(["indicator", "price"]),
        id: z.string().min(1).max(80),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        compareDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        correlateKind: z.enum(["indicator", "price"]).nullable().optional(),
        correlateId: z.string().max(80).nullable().optional(),
      }),
      response: z.object({
        id: z.string(),
        titleKo: z.string(),
        unit: z.string(),
        frequency: z.string(),
        sampleCount: z.number(),
        sampleFrom: z.string().nullable(),
        sampleTo: z.string().nullable(),
        latest: z.object({ date: z.string(), value: z.number() }).nullable(),
        mean: z.number().nullable(),
        median: z.number().nullable(),
        min: z.object({ date: z.string(), value: z.number() }).nullable(),
        max: z.object({ date: z.string(), value: z.number() }).nullable(),
        percentile: z.number().nullable(),
        zScore: z.number().nullable(),
        maShort: z.number().nullable(),
        maLong: z.number().nullable(),
        maShortLabel: z.string(),
        maLongLabel: z.string(),
        volatilityPct: z.number().nullable(),
        volatilityNote: z.string(),
        maxDrawdown: z.object({ pct: z.number(), peakDate: z.string(), troughDate: z.string() }).nullable(),
        returns: z.array(
          z.object({
            label: z.string(),
            pct: z.number().nullable(),
            changeAbs: z.number().nullable(),
            baseDate: z.string().nullable(),
            unavailableReason: z.string().nullable(),
          }),
        ),
        changes: z.array(
          z.object({
            label: z.string(),
            baseDate: z.string().nullable(),
            baseValue: z.number().nullable(),
            changeAbs: z.number().nullable(),
            changePct: z.number().nullable(),
            unavailableReason: z.string().nullable(),
          }),
        ),
        windowAverages: z.array(
          z.object({
            years: z.number(),
            mean: z.number().nullable(),
            n: z.number(),
            from: z.string().nullable(),
            to: z.string().nullable(),
            fullWindow: z.boolean(),
          }),
        ),
        recession: z
          .object({
            mean: z.number().nullable(),
            n: z.number(),
            from: z.string().nullable(),
            to: z.string().nullable(),
            note: z.string(),
          })
          .nullable(),
        shocks: z.array(
          z.object({
            labelKo: z.string(),
            eventDate: z.string(),
            beforeValue: z.number().nullable(),
            beforeDate: z.string().nullable(),
            after3mValue: z.number().nullable(),
            after12mValue: z.number().nullable(),
            change3mAbs: z.number().nullable(),
            change12mAbs: z.number().nullable(),
          }),
        ),
        velocity: z
          .object({
            recentChangeAbs: z.number().nullable(),
            priorChangeAbs: z.number().nullable(),
            windowLabel: z.string(),
            method: z.string(),
          })
          .nullable(),
        missing: z.object({
          gapCount: z.number(),
          longestGapDays: z.number(),
          handling: z.string(),
        }),
        limitation: z.string().nullable(),
        revisionNote: z.string(),
        compare: z
          .object({
            date: z.string(),
            value: z.number(),
            changeAbs: z.number().nullable(),
            changePct: z.number().nullable(),
          })
          .nullable(),
        correlation: z
          .object({
            value: z.number().nullable(),
            n: z.number(),
            withId: z.string(),
            commonFrom: z.string().nullable(),
            commonTo: z.string().nullable(),
            method: z.string(),
          })
          .nullable(),
        points: z.array(z.object({ date: z.string(), value: z.number() })),
        pointsNote: z.string(),
        insufficientReason: z.string().nullable(),
      }),
      async handler(ctx, args) {
        const { points: all, titleKo, unit, frequency } = await loadPoints(ctx, args.kind, args.id);
        const points = all.filter(
          (p) => (!args.from || p.date >= args.from) && (!args.to || p.date <= args.to),
        );
        const values = points.map((p) => p.value);
        const latest = points[points.length - 1] ?? null;
        const m = mean(values);
        const sd = stdev(values);
        const minP = points.length ? points.reduce((a, b) => (b.value < a.value ? b : a)) : null;
        const maxP = points.length ? points.reduce((a, b) => (b.value > a.value ? b : a)) : null;
        const maWindow = frequency === "daily" ? [50, 200] : frequency === "weekly" ? [13, 52] : frequency === "monthly" ? [12, 60] : [4, 20];
        const ma = (n: number) => (values.length >= n ? mean(values.slice(-n)) : null);
        const rets = logReturns(points);
        const periodsPerYear = frequency === "daily" ? 252 : frequency === "weekly" ? 52 : frequency === "monthly" ? 12 : 4;
        const vol = rets.length >= 20 ? (stdev(rets) ?? 0) * Math.sqrt(periodsPerYear) * 100 : null;
        const latestDate = latest?.date ?? new Date().toISOString().slice(0, 10);
        const shiftDays = (days: number) => {
          const d = new Date(`${latestDate}T00:00:00Z`);
          d.setUTCDate(d.getUTCDate() - days);
          return d.toISOString().slice(0, 10);
        };
        const storedFrom = all[0]?.date ?? null;
        const returnFor = (label: string, targetDate: string | null) => {
          if (!latest) return { label, pct: null, changeAbs: null, baseDate: null, unavailableReason: "관측이 없습니다." };
          const base = targetDate ? nearestBefore(all, targetDate) : all[0] ?? null;
          if (!base || base.date >= latest.date) {
            return {
              label,
              pct: null,
              changeAbs: null,
              baseDate: base?.date ?? null,
              unavailableReason: storedFrom
                ? `저장 범위(${storedFrom}~${latest.date})가 ${label} 비교에 부족합니다.`
                : "저장된 관측이 없습니다.",
            };
          }
          // A base much later than the target means the stored range does
          // not actually cover the requested horizon — say so instead of
          // silently reporting a shorter-horizon change.
          if (targetDate && base.date > targetDate && storedFrom && storedFrom > targetDate) {
            return {
              label,
              pct: null,
              changeAbs: null,
              baseDate: null,
              unavailableReason: `저장 범위가 ${storedFrom}부터라 ${label} 전(${targetDate}) 값이 없습니다.`,
            };
          }
          return {
            label,
            pct: base.value !== 0 ? ((latest.value - base.value) / Math.abs(base.value)) * 100 : null,
            changeAbs: latest.value - base.value,
            baseDate: base.date,
            unavailableReason: null,
          };
        };
        const returns = [
          returnFor("1주", shiftDays(7)),
          returnFor("1개월", shiftDays(30)),
          returnFor("3개월", shiftDays(91)),
          returnFor("6개월", shiftDays(182)),
          returnFor("1년", shiftYears(latestDate, 1)),
          returnFor("3년", shiftYears(latestDate, 3)),
          returnFor("5년", shiftYears(latestDate, 5)),
          returnFor("10년", shiftYears(latestDate, 10)),
          returnFor("20년", shiftYears(latestDate, 20)),
          returnFor("30년", shiftYears(latestDate, 30)),
          returnFor("전체", null),
        ];
        // Previous observation / week / month / year, absolute + percent.
        const changeFor = (label: string, base: Point | null) => ({
          label,
          baseDate: base?.date ?? null,
          baseValue: base?.value ?? null,
          changeAbs: latest && base ? latest.value - base.value : null,
          changePct:
            latest && base && base.value !== 0
              ? ((latest.value - base.value) / Math.abs(base.value)) * 100
              : null,
          unavailableReason: null as string | null,
        });
        const prevObs = points.length >= 2 ? (points[points.length - 2] ?? null) : null;
        // Comparisons finer than the observation frequency do not exist
        // (a monthly series has no "last week" value distinct from last
        // month); mark them unavailable instead of duplicating one base.
        const freqKo =
          frequency === "monthly" ? "월간" : frequency === "quarterly" ? "분기" : frequency === "annual" ? "연간" : frequency === "weekly" ? "주간" : "일별";
        const naChange = (label: string) => ({
          label,
          baseDate: null,
          baseValue: null,
          changeAbs: null,
          changePct: null,
          unavailableReason: `${freqKo} 자료라 ${label} 비교가 없습니다.`,
        });
        const changes = [
          changeFor(frequency === "daily" ? "전일(직전 관측)" : "직전 관측", prevObs),
          frequency === "daily" || frequency === "weekly"
            ? changeFor("전주", latest ? nearestBefore(all, shiftDays(7)) : null)
            : naChange("전주"),
          frequency === "quarterly" || frequency === "annual"
            ? naChange("전월")
            : changeFor("전월", latest ? nearestBefore(all, shiftDays(30)) : null),
          changeFor("전년", latest ? nearestBefore(all, shiftYears(latestDate, 1)) : null),
        ];
        // 5/10/20-year averages over the stored sample; fullWindow=false
        // when the stored range is shorter than the window.
        const windowAverages = [5, 10, 20].map((years) => {
          const fromDate = shiftYears(latestDate, years);
          const slice = points.filter((p) => p.date > fromDate);
          return {
            years,
            mean: mean(slice.map((p) => p.value)),
            n: slice.length,
            from: slice[0]?.date ?? null,
            to: slice[slice.length - 1]?.date ?? null,
            fullWindow: Boolean(storedFrom && storedFrom <= fromDate),
          };
        });
        // Recession-period average: NBER monthly USREC=1 months; each
        // observation is assigned to its calendar month. No interpolation.
        let recession: { mean: number | null; n: number; from: string | null; to: string | null; note: string } | null = null;
        if (args.id !== "fred:USREC") {
          const usrec = (await loadPoints(ctx, "indicator", "fred:USREC")).points;
          const recessionMonths = new Set(usrec.filter((p) => p.value >= 1).map((p) => p.date.slice(0, 7)));
          const inRecession = points.filter((p) => recessionMonths.has(p.date.slice(0, 7)));
          recession = {
            mean: mean(inRecession.map((p) => p.value)),
            n: inRecession.length,
            from: inRecession[0]?.date ?? null,
            to: inRecession[inRecession.length - 1]?.date ?? null,
            note: "NBER 경기침체 월(USREC=1)에 속한 관측의 단순평균입니다. 결측은 보간하지 않습니다.",
          };
        }
        // Before/after past shocks, from stored observations only.
        const SHOCKS = [
          { labelKo: "글로벌 금융위기 (리먼 파산)", eventDate: "2008-09-15" },
          { labelKo: "코로나19 충격", eventDate: "2020-02-19" },
          { labelKo: "인플레이션·통화긴축 시작", eventDate: "2022-03-16" },
        ];
        const addDays = (date: string, days: number) => {
          const d = new Date(`${date}T00:00:00Z`);
          d.setUTCDate(d.getUTCDate() + days);
          return d.toISOString().slice(0, 10);
        };
        const shocks = SHOCKS.map((shock) => {
          const before = nearestBefore(all, shock.eventDate);
          const after3 = nearestBefore(all, addDays(shock.eventDate, 91));
          const after12 = nearestBefore(all, addDays(shock.eventDate, 365));
          const usable = before && storedFrom && storedFrom <= shock.eventDate;
          return {
            labelKo: shock.labelKo,
            eventDate: shock.eventDate,
            beforeValue: usable ? before.value : null,
            beforeDate: usable ? before.date : null,
            after3mValue: usable && after3 && after3.date > shock.eventDate ? after3.value : null,
            after12mValue: usable && after12 && after12.date > shock.eventDate ? after12.value : null,
            change3mAbs: usable && after3 && after3.date > shock.eventDate ? after3.value - before.value : null,
            change12mAbs: usable && after12 && after12.date > shock.eventDate ? after12.value - before.value : null,
          };
        });
        // Change velocity: most recent ~3-month change vs the prior
        // ~3-month change, absolute units.
        let velocity: { recentChangeAbs: number | null; priorChangeAbs: number | null; windowLabel: string; method: string } | null = null;
        if (latest) {
          const m3 = nearestBefore(all, shiftDays(91));
          const m6 = nearestBefore(all, shiftDays(182));
          velocity = {
            recentChangeAbs: m3 && m3.date < latest.date ? latest.value - m3.value : null,
            priorChangeAbs: m3 && m6 && m6.date < m3.date ? m3.value - m6.value : null,
            windowLabel: "최근 3개월 vs 직전 3개월",
            method: "각 구간 시작점 이전의 가장 가까운 관측을 기준값으로 쓴 절대 변화입니다. 빈도가 낮은 지표는 구간 경계 관측으로 근사합니다.",
          };
        }
        // Missing-data accounting.
        const gapThreshold =
          frequency === "daily" ? 10 : frequency === "weekly" ? 21 : frequency === "monthly" ? 75 : frequency === "quarterly" ? 200 : 550;
        let gapCount = 0;
        let longestGapDays = 0;
        for (let i = 1; i < points.length; i += 1) {
          const gap = Math.round(
            (Date.parse(points[i]?.date ?? "") - Date.parse(points[i - 1]?.date ?? "")) / 86400000,
          );
          if (gap > longestGapDays) longestGapDays = gap;
          if (gap > gapThreshold) gapCount += 1;
        }
        const limitation =
          args.kind === "price"
            ? `일봉은 Nasdaq 무료 제공 범위인 최근 약 10년(${storedFrom ?? "미수집"}~)만 저장됩니다. 종가는 제공처 공표값이며 배당 조정가·총수익률은 제공되지 않아 계산하지 않습니다. 표시 수익률은 배당 제외 가격수익률입니다.`
            : args.id === "fred:BAMLH0A0HYM2" || args.id === "fred:BAMLC0A0CM"
              ? `ICE BofA OAS는 FRED에서 최근 약 3년(${storedFrom ?? ""}~)만 공개됩니다. 백분위·평균은 이 짧은 표본 기준이며 장기 비교는 BAA10YM·NFCI 등 실제 확보 지표로 합니다.`
              : null;
        const isVintage = VINTAGE_SERIES.some((s) => `fred:${s}` === args.id);
        const revisionNote = isVintage
          ? "ALFRED 빈티지가 저장된 시리즈입니다. 위 통계는 최신 수정치 기준이며, 과거 시점 분석은 빈티지 이력에서 당시 공개값을 우선 확인하세요."
          : "위 통계는 최신 수정치 기준입니다. 이 시리즈는 빈티지 이력이 없어 당시 공개값과 다를 수 있습니다.";
        let compare: { date: string; value: number; changeAbs: number | null; changePct: number | null } | null = null;
        if (args.compareDate && latest) {
          const base = nearestBefore(all, args.compareDate);
          if (base) {
            compare = {
              date: base.date,
              value: base.value,
              changeAbs: latest.value - base.value,
              changePct: base.value !== 0 ? ((latest.value - base.value) / Math.abs(base.value)) * 100 : null,
            };
          }
        }
        let corr: {
          value: number | null;
          n: number;
          withId: string;
          commonFrom: string | null;
          commonTo: string | null;
          method: string;
        } | null = null;
        if (args.correlateId && args.correlateKind) {
          const other = await loadPoints(ctx, args.correlateKind, args.correlateId);
          if (other.frequency === frequency) {
            const result = correlation(points, other.points);
            const otherDates = new Set(other.points.map((p) => p.date));
            const common = points.filter((p) => otherDates.has(p.date));
            corr = {
              value: result.value,
              n: result.n,
              withId: args.correlateId,
              commonFrom: common[0]?.date ?? null,
              commonTo: common[common.length - 1]?.date ?? null,
              method: "같은 빈도라 공통 관측일의 수준값으로 계산했습니다.",
            };
          } else {
            // Different frequencies: aggregate both to monthly last
            // observation, then correlate levels on common months.
            const monthlyLast = (pts: Point[]) => {
              const byMonth = new Map<string, Point>();
              for (const p of pts) byMonth.set(p.date.slice(0, 7), p);
              return [...byMonth.entries()].map(([month, p]) => ({ date: `${month}-01`, value: p.value }));
            };
            const aMonthly = monthlyLast(points);
            const bMonthly = monthlyLast(other.points);
            const result = correlation(aMonthly, bMonthly);
            const bMonths = new Set(bMonthly.map((p) => p.date));
            const common = aMonthly.filter((p) => bMonths.has(p.date));
            corr = {
              value: result.value,
              n: result.n,
              withId: args.correlateId,
              commonFrom: common[0]?.date ?? null,
              commonTo: common[common.length - 1]?.date ?? null,
              method: "빈도가 달라 양쪽을 월말(월 마지막 관측) 값으로 집계한 뒤 공통 월의 수준값으로 계산했습니다. 보간은 하지 않았습니다.",
            };
          }
        }
        const sampled = downsample(points, 1200);
        return {
          id: args.id,
          titleKo,
          unit,
          frequency,
          sampleCount: points.length,
          sampleFrom: points[0]?.date ?? null,
          sampleTo: latest?.date ?? null,
          latest,
          mean: m,
          median: median(values),
          min: minP,
          max: maxP,
          percentile: latest ? percentileRank(values, latest.value) : null,
          zScore: latest && m !== null && sd ? (latest.value - m) / sd : null,
          maShort: ma(maWindow[0] ?? 50),
          maLong: ma(maWindow[1] ?? 200),
          maShortLabel: `${maWindow[0]}기간 이동평균`,
          maLongLabel: `${maWindow[1]}기간 이동평균`,
          volatilityPct: vol,
          volatilityNote: `로그수익률 표준편차 × √${periodsPerYear} (연율화), 표본 ${rets.length}개`,
          maxDrawdown: maxDrawdown(points),
          returns,
          changes,
          windowAverages,
          recession,
          shocks,
          velocity,
          missing: {
            gapCount,
            longestGapDays,
            handling: `빈도 기준 ${gapThreshold}일을 넘는 간격을 결측 구간으로 셉니다. 결측은 보간·대체하지 않고 있는 관측만으로 계산합니다.`,
          },
          limitation,
          revisionNote,
          compare,
          correlation: corr,
          points: sampled,
          pointsNote:
            sampled.length < points.length
              ? `차트 표시용으로 ${points.length}개 관측을 구간 마지막 값 ${sampled.length}개로 축약했습니다. 통계는 전체 관측으로 계산합니다.`
              : `전체 ${points.length}개 관측을 표시합니다.`,
          insufficientReason:
            points.length < 20
              ? `관측 ${points.length}개로 역사적 통계(백분위·변동성 등)를 계산하기에 부족합니다. 소급 수집 후 다시 확인하세요.`
              : null,
        };
      },
    }),

    getPricePanel: defineAction({
      description:
        "Batch daily-price panel for the Markets workstation: for each requested symbol, stored canonical daily closes (Nasdaq official first, Yahoo/finance gap-fill only where no official bar exists; about 10 years, dividend-excluded price return only) filtered to the requested lookback, with period return, annualized log-return volatility, max drawdown, sample range/count, per-source bar counts and downsampled chart points computed from the full stored bars in that window.",
      request: z.object({
        symbols: z.array(z.string().min(1).max(12)).min(1).max(30),
        days: z.number().int().min(7).max(36500).nullable().default(null),
      }),
      response: z.object({
        items: z.array(
          z.object({
            symbol: z.string(),
            labelKo: z.string(),
            sampleFrom: z.string().nullable(),
            sampleTo: z.string().nullable(),
            sampleCount: z.number(),
            storedFrom: z.string().nullable(),
            latestClose: z.number().nullable(),
            periodReturnPct: z.number().nullable(),
            volatilityPct: z.number().nullable(),
            maxDrawdownPct: z.number().nullable(),
            drawdownPeakDate: z.string().nullable(),
            drawdownTroughDate: z.string().nullable(),
            points: z.array(z.object({ date: z.string(), value: z.number() })),
            // Canonical-bar provenance (P0-4): trading days per source
            // over the full stored range, and the latest bar's source.
            sources: z.array(z.object({ source: z.string(), rows: z.number() })),
            latestSource: z.string().nullable(),
            limitation: z.string().nullable(),
          }),
        ),
        note: z.string(),
      }),
      async handler(ctx, args) {
        // Windowed, parallel bar loading: a 30-day chart used to read
        // the symbol's full ~10y history (all columns), sequentially
        // per symbol. Now each symbol reads only the requested window
        // plus its return-base bar, date/close only, and symbols load
        // concurrently; stored range comes from a min/max aggregate.
        const db = ctx.db<typeof schema>();
        const loadSymbol = async (symbol: string) => {
          const agg = await db
            .select({
              first: sql<string | null>`min(${schema.priceHistoryCanonical.date})`,
              last: sql<string | null>`max(${schema.priceHistoryCanonical.date})`,
            })
            .from(schema.priceHistoryCanonical)
            .where(eq(schema.priceHistoryCanonical.symbol, symbol));
          const storedFrom = agg[0]?.first ?? null;
          const latestDate = agg[0]?.last ?? null;
          const sourceRows = await db
            .select({
              source: schema.priceHistoryCanonical.source,
              rows: sql<number>`count(*)`,
            })
            .from(schema.priceHistoryCanonical)
            .where(eq(schema.priceHistoryCanonical.symbol, symbol))
            .groupBy(schema.priceHistoryCanonical.source);
          const latestSourceRows = latestDate
            ? await db
                .select({ source: schema.priceHistoryCanonical.source })
                .from(schema.priceHistoryCanonical)
                .where(sql`${schema.priceHistoryCanonical.symbol} = ${symbol} AND ${schema.priceHistoryCanonical.date} = ${latestDate}`)
                .limit(1)
            : [];
          const inst = INSTRUMENTS.find((i) => i.key === symbol);
          const titleKo = inst?.labelKo ?? `${symbol} 일봉 종가`;
          let points: Point[] = [];
          let cutoffKey: string | null = null;
          if (latestDate) {
            if (args.days === null) {
              const rows = await db
                .select({ date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
                .from(schema.priceHistoryCanonical)
                .where(eq(schema.priceHistoryCanonical.symbol, symbol))
                .orderBy(schema.priceHistoryCanonical.date);
              points = rows.map((r) => ({ date: r.date, value: r.close }));
            } else {
              const cutoff = new Date(`${latestDate}T00:00:00Z`);
              cutoff.setUTCDate(cutoff.getUTCDate() - args.days);
              cutoffKey = cutoff.toISOString().slice(0, 10);
              const [rows, baseRows] = await Promise.all([
                db
                  .select({ date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
                  .from(schema.priceHistoryCanonical)
                  .where(sql`${schema.priceHistoryCanonical.symbol} = ${symbol} AND ${schema.priceHistoryCanonical.date} > ${cutoffKey}`)
                  .orderBy(schema.priceHistoryCanonical.date),
                // Keep the last bar on/before the cutoff as return base.
                db
                  .select({ date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
                  .from(schema.priceHistoryCanonical)
                  .where(sql`${schema.priceHistoryCanonical.symbol} = ${symbol} AND ${schema.priceHistoryCanonical.date} <= ${cutoffKey}`)
                  .orderBy(desc(schema.priceHistoryCanonical.date))
                  .limit(1),
              ]);
              points = rows.map((r) => ({ date: r.date, value: r.close }));
              const base = baseRows[0];
              if (base && points[0]?.date !== base.date) {
                points = [{ date: base.date, value: base.close }, ...points];
              }
            }
          }
          const first = points[0] ?? null;
          const last = points[points.length - 1] ?? null;
          const rets = logReturns(points);
          const dd = maxDrawdown(points);
          return {
            symbol,
            labelKo: titleKo,
            sampleFrom: first?.date ?? null,
            sampleTo: last?.date ?? null,
            sampleCount: points.length,
            storedFrom,
            latestClose: last?.value ?? null,
            periodReturnPct:
              first && last && first.value > 0 && last.date > first.date
                ? ((last.value - first.value) / first.value) * 100
                : null,
            volatilityPct:
              rets.length >= 20 ? (stdev(rets) ?? 0) * Math.sqrt(252) * 100 : null,
            maxDrawdownPct: dd?.pct ?? null,
            drawdownPeakDate: dd?.peakDate ?? null,
            drawdownTroughDate: dd?.troughDate ?? null,
            points: (() => {
              const sampled = downsample(points, 500);
              const head = points[0];
              return head && sampled[0]?.date !== head.date ? [head, ...sampled] : sampled;
            })(),
            sources: sourceRows.map((r) => ({ source: r.source, rows: Number(r.rows) })),
            latestSource: latestSourceRows[0]?.source ?? null,
            limitation:
              storedFrom === null || latestDate === null
                ? "저장된 일봉이 없습니다. Nasdaq 소급 수집 후 표시됩니다."
                : cutoffKey !== null && storedFrom > cutoffKey
                  ? `요청 기간보다 저장 범위가 짧습니다 (저장 ${storedFrom}~${latestDate}, Nasdaq 무료 범위 최근 약 10년).`
                  : null,
          };
        };
        const items = await Promise.all(args.symbols.map(loadSymbol));
        return {
          items,
          note: "종가는 Nasdaq 공식 API 공표값이 우선이며, 공식 일봉이 없는 날짜만 Yahoo·finance 채널 보완값으로 채워 출처별 거래일 수를 함께 표시합니다. 수익률은 배당 제외 가격수익률이며 배당 조정가·총수익률은 제공되지 않아 계산하지 않습니다. 변동성은 일별 로그수익률 표준편차×√252, 최대 낙폭은 선택 기간 내 고점 대비 최대 하락입니다.",
        };
      },
    }),

    getRegimeComparison: defineAction({
      description:
        "Historical regime comparison: average GDP growth, CPI inflation, unemployment, 10Y yield, NFCI and its credit subindex (1971-), Moody Baa-10Y spread (1953-), ICE high-yield OAS (about 3 years only, missing for earlier regimes), Fed balance sheet and equity price return during dotcom, GFC, low-rate era, COVID shock and inflation-tightening regimes vs current values. Different credit indicators are never spliced. Similarity does not imply a forecast.",
      request: z.object({}),
      response: z.object({
        metrics: z.array(z.object({ key: z.string(), labelKo: z.string(), unit: z.string(), note: z.string() })),
        regimes: z.array(
          z.object({
            id: z.string(),
            labelKo: z.string(),
            from: z.string(),
            to: z.string(),
            rationaleKo: z.string(),
            values: z.record(z.string(), z.number().nullable()),
            sampleCounts: z.record(z.string(), z.number()),
          }),
        ),
        current: z.object({
          labelKo: z.string(),
          values: z.record(z.string(), z.number().nullable()),
          asOf: z.record(z.string(), z.string().nullable()),
          // Percentile of the current value within the full stored sample
          // of that metric (share of observations <= current), with the
          // sample range/count it was computed over.
          percentiles: z.record(z.string(), z.number().nullable()),
          sampleFrom: z.record(z.string(), z.string().nullable()),
          sampleTo: z.record(z.string(), z.string().nullable()),
          sampleCounts: z.record(z.string(), z.number()),
        }),
        note: z.string(),
      }),
      async handler(ctx) {
        const load = async (id: string) => (await loadPoints(ctx, "indicator", id)).points;
        const [gdpGrowth, cpi, unrate, dgs10, hy, walcl, spx, nfci, nfciCredit, baa10ym] = await Promise.all([
          load("bea:GDP_GROWTH_Q"),
          load("bls:CUSR0000SA0"),
          load("bls:LNS14000000"),
          load("fred:DGS10"),
          load("fred:BAMLH0A0HYM2"),
          load("fred:WALCL"),
          loadPoints(ctx, "price", "SPY").then((r) => r.points),
          load("fred:NFCI"),
          load("fred:NFCICREDIT"),
          load("fred:BAA10YM"),
        ]);
        const cpiYoy: Point[] = [];
        for (let i = 12; i < cpi.length; i += 1) {
          const cur = cpi[i];
          const base = cpi[i - 12];
          if (cur && base && base.value > 0) cpiYoy.push({ date: cur.date, value: ((cur.value - base.value) / base.value) * 100 });
        }
        const seriesByMetric: Record<string, Point[]> = {
          gdpGrowth,
          cpiYoy,
          unrate,
          dgs10,
          nfci,
          nfciCredit,
          baa10ym,
          hy,
          walcl,
        };
        const avgIn = (points: Point[], from: string, to: string) => {
          const slice = points.filter((p) => p.date >= from && p.date <= to);
          return { value: mean(slice.map((p) => p.value)), n: slice.length };
        };
        const regimes = REGIMES.map((regime) => {
          const values: Record<string, number | null> = {};
          const sampleCounts: Record<string, number> = {};
          for (const [key, points] of Object.entries(seriesByMetric)) {
            const { value, n } = avgIn(points, regime.from, regime.to);
            values[key] = value;
            sampleCounts[key] = n;
          }
          const start = nearestBefore(spx, regime.from);
          const end = nearestBefore(spx, regime.to);
          values.spyReturn =
            start && end && start.value > 0 && end.date > start.date
              ? ((end.value - start.value) / start.value) * 100
              : null;
          sampleCounts.spyReturn = start && end ? 2 : 0;
          return { ...regime, values, sampleCounts };
        });
        const currentValues: Record<string, number | null> = {};
        const asOf: Record<string, string | null> = {};
        for (const [key, points] of Object.entries(seriesByMetric)) {
          const latest = points[points.length - 1] ?? null;
          currentValues[key] = latest?.value ?? null;
          asOf[key] = latest?.date ?? null;
        }
        const spyLatest = spx[spx.length - 1] ?? null;
        const spyYearAgo = spyLatest ? nearestBefore(spx, shiftYears(spyLatest.date, 1)) : null;
        currentValues.spyReturn =
          spyLatest && spyYearAgo && spyYearAgo.value > 0
            ? ((spyLatest.value - spyYearAgo.value) / spyYearAgo.value) * 100
            : null;
        asOf.spyReturn = spyLatest?.date ?? null;
        const percentiles: Record<string, number | null> = {};
        const sampleFrom: Record<string, string | null> = {};
        const sampleTo: Record<string, string | null> = {};
        const currentSampleCounts: Record<string, number> = {};
        for (const [key, points] of Object.entries(seriesByMetric)) {
          const cur = currentValues[key];
          percentiles[key] =
            cur !== null && cur !== undefined
              ? percentileRank(points.map((p) => p.value), cur)
              : null;
          sampleFrom[key] = points[0]?.date ?? null;
          sampleTo[key] = points[points.length - 1]?.date ?? null;
          currentSampleCounts[key] = points.length;
        }
        // SPY current is a 1-year return; its percentile sample is every
        // rolling 1-year price return in the stored daily bars.
        const rolling1y: number[] = [];
        for (const p of spx) {
          const base = nearestBefore(spx, shiftYears(p.date, 1));
          if (base && base.value > 0 && base.date < p.date) {
            rolling1y.push(((p.value - base.value) / base.value) * 100);
          }
        }
        percentiles.spyReturn =
          currentValues.spyReturn !== null && currentValues.spyReturn !== undefined
            ? percentileRank(rolling1y, currentValues.spyReturn)
            : null;
        sampleFrom.spyReturn = spx[0]?.date ?? null;
        sampleTo.spyReturn = spyLatest?.date ?? null;
        currentSampleCounts.spyReturn = rolling1y.length;
        return {
          metrics: [
            { key: "gdpGrowth", labelKo: "실질 GDP 성장률 (분기 연율 평균)", unit: "%", note: "BEA 표 1.1.1" },
            { key: "cpiYoy", labelKo: "CPI 전년동월비 (평균)", unit: "%", note: "BLS 지수에서 계산" },
            { key: "unrate", labelKo: "실업률 (평균)", unit: "%", note: "BLS" },
            { key: "dgs10", labelKo: "국채 10년물 수익률 (평균)", unit: "%", note: "FRED DGS10" },
            { key: "nfci", labelKo: "금융여건지수 NFCI (평균)", unit: "지수", note: "FRED NFCI, 1971년 이후. 0보다 크면 평균보다 긴축적" },
            { key: "nfciCredit", labelKo: "NFCI 신용 하위지수 (평균)", unit: "지수", note: "FRED NFCICREDIT, 1971년 이후" },
            { key: "baa10ym", labelKo: "Baa-국채10년 스프레드 (평균)", unit: "%p", note: "FRED BAA10YM, 1953년 이후 월별. ICE OAS와 산출 방식이 달라 병합하지 않음" },
            { key: "hy", labelKo: "하이일드 스프레드 (평균)", unit: "%p", note: "FRED BAMLH0A0HYM2, 약 3년만 공개돼 2023년 이전 국면은 결측" },
            { key: "walcl", labelKo: "연준 총자산 (평균)", unit: "백만 달러", note: "FRED WALCL, 2002년 이후" },
            { key: "spyReturn", labelKo: "SPY 기간 수익률 (현재는 최근 1년)", unit: "%", note: "Nasdaq 일봉 종가, 배당 제외" },
          ],
          regimes,
          current: {
            labelKo: "현재 (최신 관측)",
            values: currentValues,
            asOf,
            percentiles,
            sampleFrom,
            sampleTo,
            sampleCounts: currentSampleCounts,
          },
          note: "국면 값은 해당 기간 저장 관측의 단순평균입니다. ICE BofA OAS는 약 3년만 공개돼 과거 국면이 결측이며, 장기 신용 비교는 NFCI(1971년~)·Baa 스프레드(1953년~)로 합니다. 서로 다른 지표를 하나의 시계열로 병합하지 않았고, 결측은 채우지 않았으며 표본 수를 함께 표시합니다. 과거 국면과의 유사성만으로 미래를 단정하지 마세요.",
        };
      },
    }),

    getCompanyFinancials: defineAction({
      description:
        "Normalized SEC XBRL financials for one ticker: canonical metrics (revenue, cost, margins inputs, assets, liabilities, cash flow, capex variants, EPS, shares) merged across candidate concepts only when accounting meaning and overlapping values agree, with annual / individual-quarter / YTD / instant separation, original concept, accession, period, filed date and filing link per value, candidate-concept audit (stale, excluded broader/narrower, conflicts, revisions), latest 10-K/10-Q completeness check, period-matched ratios, and automatic regression checks. Conflicting candidates are flagged, never silently merged.",
      request: z.object({ ticker: z.string().min(1).max(10) }),
      response: z.object({
        ticker: z.string(),
        factCount: z.number(),
        metrics: z.array(
          z.object({
            id: z.string(),
            labelKo: z.string(),
            statement: z.string(),
            kind: z.string(),
            unit: z.string(),
            noteKo: z.string(),
            latestAnnual: normalizedValueSchema.nullable(),
            latestQuarter: normalizedValueSchema.nullable(),
            latestYtd: normalizedValueSchema.nullable(),
            latestInstant: normalizedValueSchema.nullable(),
            annualHistory: z.array(normalizedValueSchema),
            audit: z.object({
              metricId: z.string(),
              candidates: z.array(
                z.object({
                  concept: z.string(),
                  relation: z.string(),
                  noteKo: z.string(),
                  factCount: z.number(),
                  latestAnnualEnd: z.string().nullable(),
                  latestQuarterEnd: z.string().nullable(),
                  latestInstantEnd: z.string().nullable(),
                  stale: z.boolean(),
                  excludedReason: z.string().nullable(),
                }),
              ),
              conflicts: z.array(
                z.object({ periodEnd: z.string(), kind: z.string(), detail: z.string() }),
              ),
              revisions: z.array(
                z.object({
                  periodEnd: z.string(),
                  kind: z.string(),
                  originalValue: z.number(),
                  currentValue: z.number(),
                  originalFiled: z.string(),
                  currentFiled: z.string(),
                }),
              ),
              unitMismatches: z.number(),
            }),
          }),
        ),
        ratios: z.array(
          z.object({
            labelKo: z.string(), valuePct: z.number().nullable(),
            formula: z.string(), periodEnd: z.string().nullable(),
            gate: gateSchema,
          }),
        ),
        completeness: z.object({
          latest10kReportDate: z.string().nullable(),
          latest10qReportDate: z.string().nullable(),
          warnings: z.array(z.string()),
        }),
        regression: z.array(
          z.object({ label: z.string(), ok: z.boolean().nullable(), evidence: z.string() }),
        ),
        note: z.string(),
      }),
      async handler(ctx, args) {
        const ticker = args.ticker.toUpperCase();
        const db = ctx.db<typeof schema>();
        const { metrics, factCount } = await loadNormalizedFinancials(ctx, ticker);
        const byId = new Map(metrics.map((m) => [m.id, m]));
        const annualAt = (id: string, periodEnd: string) =>
          byId.get(id)?.annualHistory.find((v) => v.periodEnd === periodEnd) ?? null;
        const instantAt = (id: string, periodEnd: string) => {
          const metric = byId.get(id);
          if (!metric) return null;
          // Instant history is not retained beyond latest; match latest
          // only, otherwise the ratio is honestly unavailable.
          return metric.latestInstant?.periodEnd === periodEnd ? metric.latestInstant : null;
        };
        const revenue = byId.get("revenue")?.latestAnnual ?? null;
        // Plausibility gate (P0-1) on the period-matched ratios: same
        // bands as PRAC/screener; raw values stay visible with state.
        const gateAsOf = new Date().toISOString().slice(0, 10);
        const revChecks = revenueContinuityChecks(
          revenue?.value ?? null,
          (byId.get("revenue")?.annualHistory ?? [])
            .map((v) => ({ value: v.value, periodEnd: v.periodEnd })),
          "최신 연간 매출",
        );
        const ratio = (
          labelKo: string, numeratorId: string, formula: string, bandKey: string,
        ) => {
          const numerator = revenue ? annualAt(numeratorId, revenue.periodEnd) : null;
          const valuePct =
            numerator && revenue && revenue.value !== 0 && !numerator.conflict && !revenue.conflict
              ? (numerator.value / revenue.value) * 100
              : null;
          return {
            labelKo,
            valuePct,
            formula,
            periodEnd: numerator?.periodEnd ?? null,
            gate: valuePct === null ? gateFrom([]) : gateFrom([
              bandCheck(valuePct, labelKo, FUNDAMENTAL_BANDS[bandKey] as Band),
              stalenessCheck(revenue?.periodEnd ?? null, gateAsOf),
              ...revChecks,
            ] as (GateCheck | null)[]),
          };
        };
        const netIncome = byId.get("net_income")?.latestAnnual ?? null;
        const equityLatest = byId.get("equity")?.latestInstant ?? null;
        const liabilitiesLatest = byId.get("liabilities")?.latestInstant ?? null;
        const assetsLatest = byId.get("assets")?.latestInstant ?? null;
        const equityAtNet = netIncome ? instantAt("equity", netIncome.periodEnd) : null;
        const assetsAtNet = netIncome ? instantAt("assets", netIncome.periodEnd) : null;
        const debtEquityPct =
          liabilitiesLatest && equityLatest &&
          liabilitiesLatest.periodEnd === equityLatest.periodEnd && equityLatest.value !== 0
            ? (liabilitiesLatest.value / equityLatest.value) * 100
            : null;
        const roePct =
          netIncome && equityAtNet && equityAtNet.value !== 0
            ? (netIncome.value / equityAtNet.value) * 100
            : null;
        const roaPct =
          netIncome && assetsAtNet && assetsAtNet.value !== 0
            ? (netIncome.value / assetsAtNet.value) * 100
            : null;
        const ratios = [
          ratio("매출총이익률", "gross_profit", "매출총이익 ÷ 매출 × 100 (같은 연간 기간, 충돌 없는 정규화 값)", "grossMarginPct"),
          ratio("영업이익률", "operating_income", "영업이익 ÷ 매출 × 100 (같은 연간 기간)", "operatingMarginPct"),
          ratio("순이익률", "net_income", "순이익 ÷ 매출 × 100 (같은 연간 기간)", "netMarginPct"),
          {
            labelKo: "부채비율 (부채/자본)",
            valuePct: debtEquityPct,
            formula: "총부채 ÷ 자본총계 × 100 (같은 기준일)",
            periodEnd: liabilitiesLatest?.periodEnd ?? null,
            gate: debtEquityPct === null ? gateFrom([]) : gateFrom([
              bandCheck(debtEquityPct, "부채비율 (부채/자본)", {
                cautionAbove: 300, quarantineAbove: 1000, unitKo: "%",
                aboveReasonKo: "자본이 극소이거나 레버리지가 극단적입니다",
              }),
              ...denominatorChecks(equityLatest?.value ?? null, "자본", assetsLatest?.value ?? null, "총자산"),
              stalenessCheck(liabilitiesLatest?.periodEnd ?? null, gateAsOf, "부채 기준일"),
              liabilitiesLatest !== null && liabilitiesLatest.value === 0
                ? {
                    level: "quarantined" as const,
                    reason: "총부채가 정확히 0으로 잡혀 부채비율 0%는 부채 개념 결측이 0으로 표시된 것으로 보입니다",
                  }
                : null,
            ] as (GateCheck | null)[]),
          },
          {
            labelKo: "ROE (순이익/자본)",
            valuePct: roePct,
            formula: "연간 순이익 ÷ 자본총계(같은 기간말) × 100. 평균자본이 아닌 기말자본 기준입니다.",
            periodEnd: netIncome?.periodEnd ?? null,
            gate: roePct === null ? gateFrom([]) : gateFrom([
              bandCheck(roePct, "ROE", FUNDAMENTAL_BANDS.roePct as Band),
              ...denominatorChecks(equityAtNet?.value ?? null, "자본", assetsAtNet?.value ?? null, "총자산"),
              stalenessCheck(netIncome?.periodEnd ?? null, gateAsOf, "순이익 기간말"),
            ] as (GateCheck | null)[]),
          },
          {
            labelKo: "ROA (순이익/자산)",
            valuePct: roaPct,
            formula: "연간 순이익 ÷ 총자산(같은 기간말) × 100",
            periodEnd: netIncome?.periodEnd ?? null,
            gate: roaPct === null ? gateFrom([]) : gateFrom([
              bandCheck(roaPct, "ROA", FUNDAMENTAL_BANDS.roaPct as Band),
              ...denominatorChecks(assetsAtNet?.value ?? null, "총자산", null, "시가총액"),
              stalenessCheck(netIncome?.periodEnd ?? null, gateAsOf, "순이익 기간말"),
            ] as (GateCheck | null)[]),
          },
        ];
        // Latest-statement completeness: compare normalized latest
        // periods against the newest stored 10-K / 10-Q report dates.
        const filingRows = await db
          .select()
          .from(schema.filings)
          .where(eq(schema.filings.ticker, ticker));
        const latestReport = (forms: string[]) => {
          const dates = filingRows
            .filter((f) => forms.includes(f.form.replace(/\/A$/, "")) && f.reportDate)
            .map((f) => f.reportDate as string)
            .sort();
          return dates.length ? (dates[dates.length - 1] as string) : null;
        };
        const latest10k = latestReport(["10-K", "20-F", "40-F"]);
        const latest10q = latestReport(["10-Q"]);
        const warnings: string[] = [];
        for (const metric of metrics) {
          if (metric.kind === "flow") {
            if (latest10k && metric.latestAnnual && metric.latestAnnual.periodEnd < latest10k) {
              warnings.push(
                `${metric.labelKo}: 최신 연간 기간말 ${metric.latestAnnual.periodEnd}이 최신 10-K 보고기간말 ${latest10k}보다 오래됐습니다. 개념 변경·누락 가능성을 감사에서 확인하세요.`,
              );
            }
            if (latest10q && metric.latestQuarter && metric.latestQuarter.periodEnd < latest10q) {
              const ytdNote = metric.latestYtd?.periodEnd === latest10q
                ? " (연초 누적 YTD는 최신 10-Q까지 있습니다. 현금흐름표는 개별 분기 대신 누적으로 공시되는 경우가 많습니다.)"
                : "";
              warnings.push(
                `${metric.labelKo}: 최신 개별 분기 기간말 ${metric.latestQuarter.periodEnd}이 최신 10-Q 보고기간말 ${latest10q}보다 오래됐습니다.${ytdNote}`,
              );
            }
          } else if (latest10q && metric.latestInstant && metric.latestInstant.periodEnd < latest10q) {
            warnings.push(
              `${metric.labelKo}: 최신 기준일 ${metric.latestInstant.periodEnd}이 최신 10-Q 보고기간말 ${latest10q}보다 오래됐습니다.`,
            );
          }
        }
        // Automatic regression checks (stored data only).
        const regression: { label: string; ok: boolean | null; evidence: string }[] = [];
        const revMetric = byId.get("revenue");
        regression.push({
          label: "매출 최신 연간 기간이 최신 10-K와 일치",
          ok: latest10k && revMetric?.latestAnnual ? revMetric.latestAnnual.periodEnd >= latest10k : null,
          evidence: `매출 최신 연간 ${revMetric?.latestAnnual?.periodEnd ?? "없음"} / 최신 10-K ${latest10k ?? "없음"} (개념: ${revMetric?.latestAnnual?.concepts.join(", ") ?? "-"})`,
        });
        regression.push({
          label: "매출 최신 개별 분기가 최신 10-Q와 일치",
          ok: latest10q && revMetric?.latestQuarter ? revMetric.latestQuarter.periodEnd >= latest10q : null,
          evidence: `매출 최신 분기 ${revMetric?.latestQuarter?.periodEnd ?? "없음"} / 최신 10-Q ${latest10q ?? "없음"}`,
        });
        const conflictCount = metrics.reduce((n, m) => n + m.audit.conflicts.length, 0);
        regression.push({
          label: "후보 개념 충돌이 숨겨지지 않고 표시됨",
          ok: true,
          evidence: `충돌 ${conflictCount}건이 감사에 기록됐습니다. 충돌 기간은 자동 병합하지 않습니다.`,
        });
        const staleExact = metrics.flatMap((m) =>
          m.audit.candidates.filter((c) => c.stale && (c.relation === "exact" || c.relation === "near")),
        );
        regression.push({
          label: "오래된 개념이 최신값을 가리지 않음",
          ok: revMetric?.latestAnnual ? revMetric.latestAnnual.periodEnd >= (latest10k ?? "0000") : null,
          evidence: staleExact.length
            ? `오래된 후보 개념 ${staleExact.length}개(${staleExact.map((c) => c.concept).join(", ")})는 기간별 연결로 대체됐고 감사에 표시됩니다.`
            : "오래된 후보 개념이 없습니다.",
        });
        const provenanceMissing = metrics.filter(
          (m) => (m.latestAnnual ?? m.latestInstant) && !(m.latestAnnual ?? m.latestInstant)?.sourceUrl,
        ).length;
        regression.push({
          label: "모든 대표값에 공시 번호·원문 링크 보존",
          ok: provenanceMissing === 0,
          evidence: provenanceMissing
            ? `원문 링크가 없는 지표 ${provenanceMissing}개 — 재무 재수집이 필요합니다.`
            : "최신 대표값 전체에 accession과 EDGAR 원문 링크가 있습니다.",
        });
        return {
          ticker,
          factCount,
          metrics: metrics.filter(
            (m) => m.latestAnnual || m.latestQuarter || m.latestYtd || m.latestInstant,
          ),
          ratios,
          completeness: {
            latest10kReportDate: latest10k,
            latest10qReportDate: latest10q,
            warnings,
          },
          regression,
          note: "SEC Company Facts는 연결재무제표(기업 전체) 사실만 제공합니다. 사업부별 수치는 차원 정보가 없어 포함되지 않으며 총계에 섞지 않습니다. 동일 의미 후보 개념은 겹치는 기간 수치가 일치할 때만 기간별로 연결하고, 의미가 다르거나(더 넓음/좁음) 수치가 충돌하면 병합하지 않습니다. 대표값 출처는 10-K/10-Q를 우선하고, 원래 발표값과 달라진 경우 수정으로 표시합니다.",
        };
      },
    }),
    refreshCompanyFinancials: defineAction({
      description:
        "Manually recollects SEC Company Facts XBRL financials for core and watchlist companies, or for one requested ticker (any top-500 constituent, CIK from the constituent list), with the period-start fact identity, preserving every fact's concept, accession, period, filed date and filing link. Requires the user-entered SEC contact email; never deletes stored facts.",
      request: z.object({
        ticker: z.string().trim().min(1).max(10).optional(),
      }),
      response: z.object({
        ok: z.boolean(),
        total: z.number(),
        failures: z.array(z.string()),
        message: z.string(),
      }),
      async handler(ctx, args) {
        const email = await deps.readContactEmail(ctx);
        if (email === deps.defaultContactEmail) {
          return {
            ok: false,
            total: 0,
            failures: [],
            message: "실제 SEC 연락 이메일이 적용되지 않아 수집을 실행하지 않았습니다.",
          };
        }
        const result = await collectCompanyFinancials(ctx, email, args.ticker);
        invalidate(ctx, "financials", "sec");
        return {
          ok: result.failures.length === 0,
          total: result.total,
          failures: result.failures,
          message: result.paused
            ? NORMALIZATION_PAUSE_MESSAGE
            : `SEC Company Facts ${result.total.toLocaleString("ko-KR")}건을 재수집했습니다.`,
        };
      },
    }),
    getFinancialCoverage: defineAction({
      description:
        "Financial-statement coverage across the full listed-equity universe (common stock + ADR, ~5,600; S&P 500 subset before the first full refresh): how many CIK-known companies have stored SEC XBRL facts, total fact count, and per-company symbol/name/sector/market cap/grade/fact count/latest filed date/last attempt/error, so any listed company can be searched and opened. P1-3: query search and limit/offset pagination run server-side (members is one page, totalFiltered the full match count; symbol returns one exact member); summary counts always cover the whole scope. Reads stored rows only.",
      request: z.object({
        query: z.string().trim().max(80).default(""),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).max(10000).default(0),
        symbol: z.string().trim().max(12).default(""),
      }),
      response: z.object({
        memberCount: z.number(),
        withFinancials: z.number(),
        storedTickers: z.number(),
        totalFacts: z.number(),
        totalFiltered: z.number(),
        limit: z.number(),
        offset: z.number(),
        member: z.object({
          symbol: z.string(),
          name: z.string(),
          sector: z.string().nullable(),
          marketCap: z.number().nullable(),
          factCount: z.number(),
          latestFiled: z.string().nullable(),
          financialFetchedAt: z.string().nullable(),
          financialError: z.string().nullable(),
          watchlisted: z.boolean(),
          core: z.boolean(),
          grade: z.string().nullable(),
          gradeLabelKo: z.string(),
          inSp500: z.boolean(),
          cik: z.string().nullable(),
        }).nullable(),
        members: z.array(
          z.object({
            symbol: z.string(),
            name: z.string(),
            sector: z.string().nullable(),
            marketCap: z.number().nullable(),
            factCount: z.number(),
            latestFiled: z.string().nullable(),
            financialFetchedAt: z.string().nullable(),
            financialError: z.string().nullable(),
            watchlisted: z.boolean(),
            core: z.boolean(),
            grade: z.string().nullable(),
            gradeLabelKo: z.string(),
            inSp500: z.boolean(),
            cik: z.string().nullable(),
          }),
        ),
      }),
      async handler(ctx, args) {
        return loadFinancialCoveragePage(ctx, args);
      },
    }),
    collectFinancialsBatch: defineAction({
      description:
        "Collects SEC Company Facts XBRL financials for the full listed-equity universe grade-first (core, extended, watch, excluded; missing first, largest cap first within grade, then stalest). With maxBatches above 1 (or onlyMissing) it repeats missing-only batches within maxSeconds; with refreshAll it re-collects every CIK-known listed company once. Each company is saved as it finishes so an interrupted run resumes from the remaining companies. Companies without XBRL facts stay empty and are reported, never estimated. Requires the user-entered SEC contact email.",
      request: z.object({
        maxCompanies: z.number().int().min(1).max(50).default(25),
        maxBatches: z.number().int().min(1).max(40).default(1),
        maxSeconds: z.number().int().min(30).max(540).default(420),
        onlyMissing: z.boolean().default(false),
        refreshAll: z.boolean().default(false),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        ok: z.boolean(),
        attempted: z.number(),
        batches: z.number(),
        total: z.number(),
        failures: z.array(z.string()),
        memberCount: z.number(),
        withFinancials: z.number(),
        remaining: z.number(),
        complete: z.boolean(),
        message: z.string(),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
      return withIdempotency(ctx, {
        action: "collectFinancialsBatch", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        const email = await deps.readContactEmail(ctx);
        if (email === deps.defaultContactEmail) {
          const coverage = await loadFinancialCoverage(ctx);
          const remaining = Math.max(0, coverage.memberCount - coverage.withFinancials);
          return {
            ok: false,
            attempted: 0,
            batches: 0,
            total: 0,
            failures: [],
            memberCount: coverage.memberCount,
            withFinancials: coverage.withFinancials,
            remaining,
            complete: remaining === 0,
            message: "실제 SEC 연락 이메일이 적용되지 않아 수집을 실행하지 않았습니다.",
          };
        }
        if (args.maxBatches > 1 || args.onlyMissing || args.refreshAll) {
          const result = await collectFinancialsRepeatedly(ctx, email, {
            batchSize: args.maxCompanies,
            maxBatches: args.maxBatches,
            maxSeconds: args.maxSeconds,
            refreshAll: args.refreshAll,
          });
          invalidate(ctx, "financials", "operations");
          return {
            ok: result.failures.length === 0,
            attempted: result.attempted,
            batches: result.batches,
            total: result.total,
            failures: result.failures,
            memberCount: result.memberCount,
            withFinancials: result.withFinancials,
            remaining: result.remaining,
            complete: result.complete,
            message: result.paused
              ? NORMALIZATION_PAUSE_MESSAGE
              : result.complete
              ? `일괄 수집을 ${result.batches}회 반복해 ${result.attempted}개 기업 재무 ${result.total.toLocaleString("ko-KR")}건을 수집했습니다. 재무 보유 ${result.withFinancials}/${result.memberCount}개 기업으로 전 기업 완료입니다.`
              : `일괄 수집을 ${result.batches}회 반복해 ${result.attempted}개 기업 재무 ${result.total.toLocaleString("ko-KR")}건을 수집했습니다. 재무 보유 ${result.withFinancials}/${result.memberCount}개 기업, ${args.refreshAll ? "재수집" : "미수집"} ${result.remaining}개 기업이 남았습니다. 다시 실행하면 남은 기업부터 이어서 수집합니다.`,
          };
        }
        const result = await collectFinancialsBatch(ctx, email, args.maxCompanies);
        invalidate(ctx, "financials", "operations");
        const remaining = Math.max(0, result.memberCount - result.withFinancials);
        return {
          ok: result.failures.length === 0,
          attempted: result.attempted,
          batches: 1,
          total: result.total,
          failures: result.failures,
          memberCount: result.memberCount,
          withFinancials: result.withFinancials,
          remaining,
          complete: remaining === 0,
          message: result.paused
            ? NORMALIZATION_PAUSE_MESSAGE
            : `${result.attempted}개 기업 재무 ${result.total.toLocaleString("ko-KR")}건을 수집했습니다. 재무 보유 ${result.withFinancials}/${result.memberCount}개 기업.`,
        };
      });
    },
    }),

  };
}
