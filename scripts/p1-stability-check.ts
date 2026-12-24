// P1 stabilization reproduction tests (2026-12-25).
//
// Runs the REAL server implementations (idempotency.ts, job-lease.ts)
// against an isolated in-memory SQLite database — never the
// operating app.db. Covers: concurrent same-key idempotency (body
// executes once), in-progress rejection, completed replay, payload
// conflict, failure recovery, expired-claim takeover with stale
// owner overwrite blocked, legacy completed-record compatibility,
// and run ownership (A expires, B starts, A's delayed callback
// rejected with B's state/lease/counters intact, normal B
// completion, duplicate callback, multi-part aggregation).
//
// Run: bun scripts/p1-stability-check.ts

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "../server/src/schema";
import { withIdempotency } from "../server/src/idempotency";
import {
  claimJobLease, claimRunPartChannel, claimStandalonePartOrBlock, extendJobLeaseToRun,
  finishOwnedOperationRun, readJobState, recordRunPart,
  registerRunParts, verifyRunCallback,
} from "../server/src/job-lease";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freshCtx(
  seedLegacy?: (sqlite: Database) => void,
): Promise<{ ctx: Ctx; sqlite: Database }> {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE operation_job_state (
      job_key text PRIMARY KEY, enabled integer NOT NULL DEFAULT 1,
      auto_paused integer NOT NULL DEFAULT 0,
      consecutive_failures integer NOT NULL DEFAULT 0,
      paused_until integer, last_checked_at integer,
      lease_owner text, lease_expires_at integer, heartbeat_at integer,
      last_success_at integer, updated_at integer NOT NULL);
    CREATE TABLE operation_runs (
      id integer PRIMARY KEY AUTOINCREMENT, job_key text NOT NULL,
      trigger text NOT NULL, status text NOT NULL,
      started_at integer NOT NULL, finished_at integer, summary text,
      inserted integer, updated integer, excluded integer,
      api_calls integer, agent_tasks integer NOT NULL DEFAULT 0,
      error text, detail_json text);
    -- Legacy idempotency table exactly as migration 0028 created it,
    -- then migration 0040 applied on top: this also proves the
    -- migration preserves existing completed records.
    CREATE TABLE idempotency_records (
      key text PRIMARY KEY NOT NULL, action text NOT NULL,
      payload_hash text NOT NULL, result_json text NOT NULL,
      created_at integer NOT NULL);
    CREATE INDEX idempotency_records_created_idx
      ON idempotency_records (created_at);
  `);
  seedLegacy?.(sqlite);
  const migration = readFileSync(
    join(root, "drizzle", "0040_p1_stabilization_idempotency_run_parts.sql"),
    "utf8",
  );
  for (const stmt of migration.split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt);
  }
  const db = drizzle(sqlite, { schema });
  const ctx = { db: () => db } as unknown as Ctx;
  return { ctx, sqlite };
}

async function insertRun(
  ctx: Ctx, jobKey: string, parts: string[] = [],
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const inserted = await db.insert(schema.operationRuns).values({
    jobKey, trigger: "auto", status: "running", startedAt: new Date(),
    agentTasks: 1,
  }).returning({ id: schema.operationRuns.id });
  const runId = inserted[0]?.id ?? 0;
  await registerRunParts(ctx, runId, parts);
  return runId;
}
async function runRow(ctx: Ctx, runId: number) {
  const rows = await ctx.db<typeof schema>().select()
    .from(schema.operationRuns)
    .where((await import("drizzle-orm")).eq(schema.operationRuns.id, runId));
  return rows[0];
}

// ---------- Idempotency ----------
{
  // Legacy completed record (pre-claim shape, inserted before
  // migration 0040 runs) must survive and keep replaying.
  const { sha256Hex } = await import("../server/src/idempotency");
  const legacyHash = await sha256Hex(JSON.stringify({ n: 1 }));
  const { ctx, sqlite } = await freshCtx((db) => {
    db.exec(
      `INSERT INTO idempotency_records (key, action, payload_hash, result_json, created_at)
       VALUES ('legacy-key', 'act', '${legacyHash}', '{"ok":true,"n":1}', ${Date.now()})`,
    );
  });
  let legacyRuns = 0;
  const legacy = await withIdempotency(ctx,
    { action: "act", key: "legacy-key", payload: { n: 1 } },
    async () => { legacyRuns += 1; return { ok: true, n: 2 }; });
  check("legacy completed record replays after migration",
    legacyRuns === 0 && legacy.duplicate === true && legacy.n === 1);

  // Concurrent same key: body executes exactly once; the loser is
  // rejected in-progress (or replays if it arrives after completion).
  let executions = 0;
  const body = async () => {
    executions += 1;
    await sleep(60);
    return { ok: true, executions };
  };
  const settled = await Promise.allSettled([
    withIdempotency(ctx, { action: "act", key: "conc-key", payload: { a: 1 } }, body),
    withIdempotency(ctx, { action: "act", key: "conc-key", payload: { a: 1 } }, body),
    withIdempotency(ctx, { action: "act", key: "conc-key", payload: { a: 1 } }, body),
  ]);
  const fulfilled = settled.filter((r) => r.status === "fulfilled");
  check("concurrent same key executes body once", executions === 1,
    `executions=${executions}`);
  check("concurrent losers rejected or replayed, never executed",
    fulfilled.length >= 1
    && settled.every((r) => r.status === "rejected"
      || (r.value as { executions: number }).executions === 1));

  // Completed replay + payload conflict.
  const replay = await withIdempotency(ctx,
    { action: "act", key: "conc-key", payload: { a: 1 } }, body);
  check("completed result replayed as duplicate",
    replay.duplicate === true && executions === 1);
  let conflict = false;
  try {
    await withIdempotency(ctx,
      { action: "act", key: "conc-key", payload: { a: 2 } }, body);
  } catch { conflict = true; }
  check("same key different payload rejected", conflict && executions === 1);

  // In-progress: a second call while the body runs is rejected and
  // does not execute.
  let slowRuns = 0;
  const slow = withIdempotency(ctx,
    { action: "act", key: "slow-key", payload: {} },
    async () => { slowRuns += 1; await sleep(80); return { ok: true }; });
  await sleep(20);
  let inProgressRejected = false;
  try {
    await withIdempotency(ctx,
      { action: "act", key: "slow-key", payload: {} },
      async () => { slowRuns += 1; return { ok: true }; });
  } catch (e) {
    inProgressRejected = /진행 중/.test(String(e));
  }
  await slow;
  check("in-progress same key rejected without executing",
    inProgressRejected && slowRuns === 1);

  // Failure recovery: throw, then same-key retry succeeds.
  let attempts = 0;
  try {
    await withIdempotency(ctx, { action: "act", key: "fail-key", payload: {} },
      async () => { attempts += 1; throw new Error("boom"); });
  } catch { /* expected */ }
  const recovered = await withIdempotency(ctx,
    { action: "act", key: "fail-key", payload: {} },
    async () => { attempts += 1; return { ok: true, attempts }; });
  check("failed claim recoverable by same-key retry",
    recovered.ok === true && attempts === 2);

  // isSuccess=false is not replayed; retry re-executes.
  let softAttempts = 0;
  const soft = () => withIdempotency(ctx,
    {
      action: "act", key: "soft-key", payload: {},
      isSuccess: (r: { ok: boolean }) => r.ok,
    },
    async () => { softAttempts += 1; return { ok: softAttempts > 1 }; });
  await soft();
  const softRetry = await soft();
  check("unsuccessful result not replayed, retry executes",
    softRetry.ok === true && softAttempts === 2);

  // Expired claim takeover + stale owner cannot overwrite.
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((r) => { releaseStale = r; });
  const stalePromise = withIdempotency(ctx,
    { action: "act", key: "stale-key", payload: {}, claimTtlMs: 30 },
    async () => { await staleGate; return { ok: true, who: "stale" }; });
  await sleep(60); // claim lease expires while body still runs
  const takeover = await withIdempotency(ctx,
    { action: "act", key: "stale-key", payload: {} },
    async () => ({ ok: true, who: "takeover" }));
  releaseStale();
  let staleRejected = false;
  try { await stalePromise; } catch { staleRejected = true; }
  const afterStale = await withIdempotency(ctx,
    { action: "act", key: "stale-key", payload: {} },
    async () => ({ ok: true, who: "third" }));
  check("expired claim taken over, stale completion blocked",
    takeover.who === "takeover" && staleRejected
    && afterStale.duplicate === true && afterStale.who === "takeover");

  // Auto-dedupe window: completed inside window replays, outside
  // window re-executes.
  let windowRuns = 0;
  const windowed = () => withIdempotency(ctx,
    { action: "act", key: "window-key", payload: {}, windowMs: 40 },
    async () => { windowRuns += 1; return { ok: true, windowRuns }; });
  await windowed();
  const inside = await windowed();
  await sleep(60);
  const outside = await windowed();
  check("duplicate window replay then re-execute after window",
    inside.duplicate === true && outside.duplicate !== true
    && windowRuns === 2);
  sqlite.close();
}

// ---------- Run ownership ----------
{
  const { ctx, sqlite } = await freshCtx();
  const TTL = 60_000;
  // Run A claims the gate lease and starts with two parts.
  const tokenA = await claimJobLease(ctx, "calendar", TTL);
  const runA = await insertRun(ctx, "calendar", ["fred-releases", "schedule"]);
  const ownedA = await extendJobLeaseToRun(ctx, "calendar", runA, TTL, tokenA ?? undefined);
  check("gate token handed to run A", ownedA);

  // A second gate claim cannot steal A's live lease.
  const steal = await claimJobLease(ctx, "calendar", TTL);
  check("live lease cannot be claimed by another gate", steal === null);

  // A's lease expires; gate closes A as dead, B starts.
  sqlite.exec(
    `UPDATE operation_job_state SET lease_expires_at = ${Date.now() - 1000}
     WHERE job_key = 'calendar'`,
  );
  const closeA = await finishOwnedOperationRun(ctx, runA, "calendar", false, {
    summary: "리스 만료 — 죽은 실행으로 판정해 종료", error: "timeout",
  });
  const stateAfterClose = await readJobState(ctx, "calendar");
  check("dead run A closed, failure counted once, lease released",
    closeA.finished && closeA.ownedLease
    && stateAfterClose?.consecutiveFailures === 1
    && stateAfterClose?.leaseOwner === null);

  const tokenB = await claimJobLease(ctx, "calendar", TTL);
  const runB = await insertRun(ctx, "calendar", ["fred-releases", "schedule"]);
  await extendJobLeaseToRun(ctx, "calendar", runB, TTL, tokenB ?? undefined);

  // A's delayed callback: rejected before any data write; B intact.
  const verdictA = await verifyRunCallback(ctx, "calendar", runA, "schedule");
  const stateB = await readJobState(ctx, "calendar");
  const rowB = await runRow(ctx, runB);
  check("delayed A callback rejected, B state/lease/counters intact",
    !verdictA.ok
    && stateB?.leaseOwner === `run:${runB}`
    && stateB?.consecutiveFailures === 1
    && rowB?.status === "running");

  // Even if A somehow records a part / finishes, B is untouched.
  await recordRunPart(ctx, runA, "calendar", "schedule", true, {
    summary: "A 지연 결과", updated: 99,
  });
  const stateAfterA = await readJobState(ctx, "calendar");
  const rowBAfterA = await runRow(ctx, runB);
  check("A part record does not move B counters or status",
    stateAfterA?.leaseOwner === `run:${runB}`
    && stateAfterA?.consecutiveFailures === 1
    && rowBAfterA?.status === "running"
    && rowBAfterA?.updated === null);

  // Normal B completion through both parts; counters finalize once.
  const verdictB1 = await verifyRunCallback(ctx, "calendar", runB, "fred-releases");
  const part1 = await recordRunPart(ctx, runB, "calendar", "fred-releases", true, {
    summary: "FRED 발표일정 10건 저장", updated: 10,
  });
  const rowMid = await runRow(ctx, runB);
  check("B first part recorded, run still running (multi-result)",
    verdictB1.ok && part1.recorded && !part1.finalized
    && part1.pendingParts.join() === "schedule"
    && rowMid?.status === "running");

  // Duplicate callback for the same part: rejected at verify and
  // records nothing at record time.
  const verdictDup = await verifyRunCallback(ctx, "calendar", runB, "fred-releases");
  const dup = await recordRunPart(ctx, runB, "calendar", "fred-releases", true, {
    summary: "중복", updated: 10,
  });
  check("duplicate part callback rejected and not double-recorded",
    !verdictDup.ok && !dup.recorded);

  const part2 = await recordRunPart(ctx, runB, "calendar", "schedule", true, {
    summary: "BLS·실적 일정 5건 저장", updated: 5,
  });
  const rowDone = await runRow(ctx, runB);
  const stateDone = await readJobState(ctx, "calendar");
  check("B completes when all parts arrive, counters aggregated once",
    part2.finalized && rowDone?.status === "succeeded"
    && rowDone?.updated === 15
    && stateDone?.consecutiveFailures === 0
    && stateDone?.lastSuccessAt !== null
    && stateDone?.leaseOwner === null);

  // Duplicate finish after completion is a no-op.
  const dupFinish = await finishOwnedOperationRun(ctx, runB, "calendar", false, {
    summary: "중복 완료", error: "late failure",
  });
  const rowAfterDup = await runRow(ctx, runB);
  const stateAfterDup = await readJobState(ctx, "calendar");
  check("duplicate finish cannot overwrite completed run/counters",
    !dupFinish.finished && rowAfterDup?.status === "succeeded"
    && stateAfterDup?.consecutiveFailures === 0);

  // Manual run overlapping a leased run: unleased finish leaves
  // counters and lease to the owner.
  const tokenC = await claimJobLease(ctx, "quotes", TTL);
  const runC = await insertRun(ctx, "quotes", ["finnhub"]);
  await extendJobLeaseToRun(ctx, "quotes", runC, TTL, tokenC ?? undefined);
  const runManual = await insertRun(ctx, "quotes", ["finnhub"]);
  const manualOwned = await extendJobLeaseToRun(ctx, "quotes", runManual, TTL);
  const manualVerdict = await verifyRunCallback(ctx, "quotes", runManual, "finnhub");
  const manualFinish = await finishOwnedOperationRun(ctx, runManual, "quotes", false, {
    summary: "수동 실패", error: "manual failure",
  });
  const quotesState = await readJobState(ctx, "quotes");
  check("overlapping manual run is unleased and cannot move counters",
    !manualOwned && !manualVerdict.ok
    && manualFinish.finished && !manualFinish.ownedLease
    && quotesState?.leaseOwner === `run:${runC}`
    && quotesState?.consecutiveFailures === 0);

  // Standalone channel lease: data-write ownership without the job
  // lease, superseded channel owner rejected.
  const runD = await insertRun(ctx, "fred", ["vintages"]);
  const channelD = await claimRunPartChannel(ctx, "fred", "vintages", runD, TTL);
  const verdictD = await verifyRunCallback(ctx, "fred", runD, "vintages");
  sqlite.exec(
    `UPDATE operation_job_state SET lease_expires_at = ${Date.now() - 1000}
     WHERE job_key = 'fred:vintages'`,
  );
  const runE = await insertRun(ctx, "fred", ["vintages"]);
  const channelE = await claimRunPartChannel(ctx, "fred", "vintages", runE, TTL);
  const verdictDStale = await verifyRunCallback(ctx, "fred", runD, "vintages");
  const verdictE = await verifyRunCallback(ctx, "fred", runE, "vintages");
  check("channel lease ownership and stale channel rejection",
    channelD && verdictD.ok && channelE && !verdictDStale.ok && verdictE.ok);
  const runF = await insertRun(ctx, "fred", ["vintages"]);
  const blockedF = await claimStandalonePartOrBlock(ctx, "fred", "vintages", runF, TTL);
  const rowF = await runRow(ctx, runF);
  check("standalone duplicate start blocked without spawning",
    !blockedF && rowF?.status === "blocked");
  sqlite.close();
}

if (failures > 0) {
  console.error(`${failures} P1 stability check(s) failed`);
  process.exit(1);
}
console.log("All P1 stability checks passed");
