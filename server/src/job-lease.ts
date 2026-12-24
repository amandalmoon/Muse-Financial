// Job lease + heartbeat (structure remediation P0-3), run ownership
// and multi-part completion (P1 stabilization, 2026-12-25).
//
// Before this, duplicate-run protection was a read-then-start check
// on the latest operation_runs row: two concurrent gate checks could
// both pass, and a "running" run gave no way to tell a live long
// collection from a dead one until the job timeout elapsed.
//
// Now the gate atomically claims a short starting lease
// (lease_owner="starting:<...>"), startOperationRun hands that exact
// token over to "run:<id>" for the job timeout, progress steps move
// heartbeat_at, and finishing releases it. A lease is claimable only
// when absent or expired — a stale heartbeat alone never steals a
// live lease (the gate closes a dead run first, which releases its
// own lease, then claims). The same rows carry the free-data
// collector lease ("free-data") and per-source gate state
// ("freedata:<source>".last_success_at), replacing the settings
// timestamps that used to hide freedata state from operations.
//
// Ownership rules for completion (P1):
// - A run row is finished by compare-and-swap on status="running";
//   a duplicate callback matches no row and changes nothing.
// - Job counters (consecutive failures, auto-pause, last success)
//   move only when the finishing run still owns the job lease
//   (lease_owner="run:<id>"). A delayed execution A whose lease
//   expired and was taken over by B can still close its own run
//   row, but cannot touch B's lease, counters, or status.
// - A manual run that starts while another run owns the lease is
//   unleased: it records its own run row, but its finish likewise
//   leaves counters and the lease to the owner.
// - Multi-callback runs register expected parts
//   (operation_run_parts). Each callback records only its own part
//   of its own run; counters finalize once when all parts arrived.
//   Ingest callbacks verify run ownership BEFORE writing collected
//   data, so a stale callback writes nothing.

import type { Ctx } from "@hatch/space-sdk";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import * as schema from "./schema";

export type JobStateRow = typeof schema.operationJobState.$inferSelect;
export type OperationRunRow = typeof schema.operationRuns.$inferSelect;

export async function readJobState(ctx: Ctx, key: string): Promise<JobStateRow | null> {
  const rows = await ctx.db<typeof schema>().select()
    .from(schema.operationJobState)
    .where(eq(schema.operationJobState.jobKey, key)).limit(1);
  return rows[0] ?? null;
}

export async function ensureJobStateRow(ctx: Ctx, key: string): Promise<JobStateRow> {
  const existing = await readJobState(ctx, key);
  if (existing) return existing;
  const now = new Date();
  await ctx.db<typeof schema>().insert(schema.operationJobState).values({
    jobKey: key, enabled: true, autoPaused: false, consecutiveFailures: 0,
    pausedUntil: null, lastCheckedAt: null, leaseOwner: null,
    leaseExpiresAt: null, heartbeatAt: null, lastSuccessAt: null, updatedAt: now,
  }).onConflictDoNothing();
  return (await readJobState(ctx, key)) ?? {
    jobKey: key, enabled: true, autoPaused: false, consecutiveFailures: 0,
    pausedUntil: null, lastCheckedAt: null, leaseOwner: null,
    leaseExpiresAt: null, heartbeatAt: null, lastSuccessAt: null, updatedAt: now,
  };
}

/**
 * Atomically claim the lease for `key`. Succeeds only when no lease
 * is held or the held lease expired. Returns the owner token, or
 * null when another execution holds the lease.
 */
export async function claimJobLease(
  ctx: Ctx, key: string, ttlMs: number,
): Promise<string | null> {
  await ensureJobStateRow(ctx, key);
  const now = Date.now();
  const owner = `starting:${now}:${Math.random().toString(36).slice(2, 10)}`;
  const claimed = await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({
      leaseOwner: owner,
      leaseExpiresAt: new Date(now + ttlMs),
      heartbeatAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(and(
      eq(schema.operationJobState.jobKey, key),
      or(
        isNull(schema.operationJobState.leaseExpiresAt),
        lt(schema.operationJobState.leaseExpiresAt, new Date(now)),
      ),
    ))
    .returning({ jobKey: schema.operationJobState.jobKey });
  return claimed.length > 0 ? owner : null;
}

/**
 * Hand a lease to the started run and extend it to the job timeout.
 * With `startingOwner` (the gate's claim token) the handover matches
 * only that exact token — a gate whose starting lease already
 * expired and was reclaimed cannot steal the new owner's lease.
 * Without it (manual path with no gate claim) the run takes the
 * lease only when it is free or expired. Returns whether this run
 * now owns the lease.
 */
export async function extendJobLeaseToRun(
  ctx: Ctx, key: string, runId: number, ttlMs: number,
  startingOwner?: string,
): Promise<boolean> {
  const now = Date.now();
  const ownership = startingOwner
    ? eq(schema.operationJobState.leaseOwner, startingOwner)
    : or(
      isNull(schema.operationJobState.leaseOwner),
      eq(schema.operationJobState.leaseOwner, `run:${runId}`),
      lt(schema.operationJobState.leaseExpiresAt, new Date(now)),
    );
  const updated = await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({
      leaseOwner: `run:${runId}`,
      leaseExpiresAt: new Date(now + ttlMs),
      heartbeatAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(and(eq(schema.operationJobState.jobKey, key), ownership))
    .returning({ jobKey: schema.operationJobState.jobKey });
  return updated.length > 0;
}

/** Progress heartbeat: move heartbeat_at and push the lease out. */
export async function heartbeatJob(
  ctx: Ctx, key: string, owner: string, ttlMs: number,
): Promise<void> {
  const now = Date.now();
  await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({
      heartbeatAt: new Date(now),
      leaseExpiresAt: new Date(now + ttlMs),
      updatedAt: new Date(now),
    })
    .where(and(
      eq(schema.operationJobState.jobKey, key),
      eq(schema.operationJobState.leaseOwner, owner),
    ));
}

/** Release only our own lease; a stolen/expired lease is left alone. */
export async function releaseJobLease(
  ctx: Ctx, key: string, owner: string,
): Promise<void> {
  const now = new Date();
  await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({ leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now, updatedAt: now })
    .where(and(
      eq(schema.operationJobState.jobKey, key),
      eq(schema.operationJobState.leaseOwner, owner),
    ));
}

export type LeaseState = "none" | "active" | "expired";

export function leaseStateOf(row: JobStateRow | null | undefined, nowMs: number): LeaseState {
  if (!row?.leaseOwner || !row.leaseExpiresAt) return "none";
  return row.leaseExpiresAt.getTime() > nowMs ? "active" : "expired";
}

/** True while `run:<runId>` owns the job lease and it has not expired. */
export async function runOwnsJobLease(
  ctx: Ctx, key: string, runId: number,
): Promise<boolean> {
  const row = await readJobState(ctx, key);
  return row?.leaseOwner === `run:${runId}`
    && row.leaseExpiresAt !== null
    && row.leaseExpiresAt.getTime() > Date.now();
}

// --- Run completion with ownership ---

export interface RunFinishOpts {
  summary?: string;
  inserted?: number | null;
  updated?: number | null;
  excluded?: number | null;
  error?: string | null;
  detail?: unknown;
}

export interface RunFinishResult {
  /** This call transitioned the run out of "running". */
  finished: boolean;
  /** The run still owned the job lease, so counters were moved. */
  ownedLease: boolean;
}

const BACKOFF_MS = [15, 30, 60, 120, 240].map((m) => m * 60_000);

/**
 * Finish one run exactly once. The run row transitions only from
 * "running" (duplicate callbacks are no-ops). Job counters and the
 * lease release apply only if this run still owns the lease; a
 * stale or unleased run closes its own row without touching the
 * current owner's state.
 */
export async function finishOwnedOperationRun(
  ctx: Ctx, runId: number, key: string, ok: boolean,
  opts: RunFinishOpts & { cleanError?: (error: string) => string } = {},
): Promise<RunFinishResult> {
  const db = ctx.db<typeof schema>();
  // Counter ownership is owner-token equality, not lease freshness:
  // a run that overran its timeout (or a dead run the gate closes)
  // still owns its counters until another run takes the lease over.
  // Data-writing callbacks are stricter (verifyRunCallback requires
  // an unexpired lease).
  const leaseRow = await readJobState(ctx, key);
  const ownedLease = leaseRow?.leaseOwner === `run:${runId}`;
  const transitioned = await db.update(schema.operationRuns).set({
    status: ok ? "succeeded" : "failed", finishedAt: new Date(),
    summary: opts.summary ?? null, inserted: opts.inserted ?? null,
    updated: opts.updated ?? null, excluded: opts.excluded ?? null,
    error: opts.error
      ? (opts.cleanError ? opts.cleanError(opts.error) : opts.error)
      : null,
    detailJson: opts.detail !== undefined
      ? JSON.stringify(opts.detail).slice(0, 8000) : null,
  }).where(and(
    eq(schema.operationRuns.id, runId),
    eq(schema.operationRuns.status, "running"),
  )).returning({ id: schema.operationRuns.id });
  if (transitioned.length === 0) {
    return { finished: false, ownedLease: false };
  }
  if (!ownedLease) {
    // Delayed/unleased execution: its own row is closed above, but
    // counters, auto-pause, last-success and the lease belong to
    // the current owner and stay untouched.
    return { finished: true, ownedLease: false };
  }
  const state = await ensureJobStateRow(ctx, key);
  if (ok) {
    await db.update(schema.operationJobState).set({
      consecutiveFailures: 0, autoPaused: false, pausedUntil: null,
      lastSuccessAt: new Date(), updatedAt: new Date(),
    }).where(and(
      eq(schema.operationJobState.jobKey, key),
      eq(schema.operationJobState.leaseOwner, `run:${runId}`),
    ));
  } else if (/used all your credits|크레딧/i.test(opts.error ?? "")) {
    // Credit exhaustion at agent-task start is not a provider
    // failure: back off for an hour without counting toward
    // auto-pause, so collection resumes on its own once credits
    // are available again.
    await db.update(schema.operationJobState).set({
      autoPaused: false,
      pausedUntil: new Date(Date.now() + 3600_000),
      updatedAt: new Date(),
    }).where(and(
      eq(schema.operationJobState.jobKey, key),
      eq(schema.operationJobState.leaseOwner, `run:${runId}`),
    ));
  } else {
    const failures = state.consecutiveFailures + 1;
    const backoff = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)] ?? 240 * 60_000;
    await db.update(schema.operationJobState).set({
      consecutiveFailures: failures,
      autoPaused: failures >= 5,
      pausedUntil: new Date(Date.now() + backoff),
      updatedAt: new Date(),
    }).where(and(
      eq(schema.operationJobState.jobKey, key),
      eq(schema.operationJobState.leaseOwner, `run:${runId}`),
    ));
  }
  await releaseJobLease(ctx, key, `run:${runId}`);
  return { finished: true, ownedLease: true };
}

// --- Multi-part runs ---

/**
 * Claim the per-part channel lease (`<jobKey>:<partKey>`) for a run
 * whose collection was started outside the job gate (manual /
 * refresh-all paths). False when another live run owns the channel;
 * that run's callback is then the only one accepted for the channel.
 */
export async function claimRunPartChannel(
  ctx: Ctx, key: string, partKey: string, runId: number, ttlMs: number,
): Promise<boolean> {
  const channelKey = `${key}:${partKey}`;
  const token = await claimJobLease(ctx, channelKey, ttlMs);
  if (!token) return false;
  return extendJobLeaseToRun(ctx, channelKey, runId, ttlMs, token);
}

/** Register the expected result parts of a run at start. */
export async function registerRunParts(
  ctx: Ctx, runId: number, partKeys: string[],
): Promise<void> {
  if (partKeys.length === 0) return;
  await ctx.db<typeof schema>().insert(schema.operationRunParts)
    .values(partKeys.map((partKey) => ({ runId, partKey, status: "pending" })))
    .onConflictDoNothing();
}

export type CallbackOwnership =
  | { ok: true; run: OperationRunRow }
  | { ok: false; reason: string };

/**
 * Verify, BEFORE any collected data is written, that a callback
 * carrying `runId` belongs to a still-running run of `key` that
 * still owns the job lease. A delayed callback from an expired /
 * superseded / already-finished run fails here and must write
 * nothing and move no counters.
 */
export async function verifyRunCallback(
  ctx: Ctx, key: string, runId: number, partKey?: string,
): Promise<CallbackOwnership> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.operationRuns)
    .where(eq(schema.operationRuns.id, runId)).limit(1);
  const run = rows[0];
  if (!run) return { ok: false, reason: `실행 ${runId} 기록이 없습니다.` };
  if (run.jobKey !== key) {
    return { ok: false, reason: `실행 ${runId}은 ${run.jobKey} 작업이라 ${key} 결과를 받을 수 없습니다.` };
  }
  if (run.status !== "running") {
    return { ok: false, reason: `실행 ${runId}은 이미 ${run.status} 상태라 지연·중복 콜백을 거부합니다.` };
  }
  // Data-write ownership: the job lease, or the per-part channel
  // lease a standalone collection claimed (parallel channels of one
  // job, e.g. FRED observations vs ALFRED vintages, do not block
  // each other, but a superseded channel owner is rejected).
  const channelOwned = partKey !== undefined
    && await runOwnsJobLease(ctx, `${key}:${partKey}`, runId);
  if (!channelOwned && !(await runOwnsJobLease(ctx, key, runId))) {
    return {
      ok: false,
      reason: `실행 ${runId}의 리스가 만료됐거나 다른 실행이 이어받아, 지연 콜백의 데이터 쓰기와 완료 판정을 거부합니다.`,
    };
  }
  if (partKey !== undefined) {
    const parts = await db.select().from(schema.operationRunParts)
      .where(and(
        eq(schema.operationRunParts.runId, runId),
        eq(schema.operationRunParts.partKey, partKey),
      )).limit(1);
    if (!parts[0]) {
      return { ok: false, reason: `실행 ${runId}에 등록되지 않은 결과 부분(${partKey})입니다.` };
    }
    if (parts[0].status !== "pending") {
      return { ok: false, reason: `실행 ${runId}의 ${partKey} 결과는 이미 기록돼 중복 콜백을 거부합니다.` };
    }
  }
  return { ok: true, run };
}

export interface PartRecordResult {
  /** This call recorded the part (false = duplicate callback). */
  recorded: boolean;
  /** All parts arrived and the run was finalized by this call. */
  finalized: boolean;
  /** Parts still pending after this call. */
  pendingParts: string[];
}

/**
 * Record one part result of a run and finalize the run (once, with
 * aggregated counters) when every registered part has arrived.
 * The part transition is a compare-and-swap on status="pending",
 * so a duplicate callback records nothing twice. Callers must have
 * verified ownership (verifyRunCallback) before writing data; the
 * finalize step re-checks lease ownership for counter movement.
 */
export async function recordRunPart(
  ctx: Ctx, runId: number, key: string, partKey: string, ok: boolean,
  opts: RunFinishOpts & { cleanError?: (error: string) => string } = {},
): Promise<PartRecordResult> {
  const db = ctx.db<typeof schema>();
  const transitioned = await db.update(schema.operationRunParts).set({
    status: ok ? "succeeded" : "failed",
    summary: opts.summary ?? null,
    inserted: opts.inserted ?? null,
    updated: opts.updated ?? null,
    excluded: opts.excluded ?? null,
    error: opts.error
      ? (opts.cleanError ? opts.cleanError(opts.error) : opts.error)
      : null,
    finishedAt: new Date(),
  }).where(and(
    eq(schema.operationRunParts.runId, runId),
    eq(schema.operationRunParts.partKey, partKey),
    eq(schema.operationRunParts.status, "pending"),
  )).returning({ partKey: schema.operationRunParts.partKey });
  if (transitioned.length > 0) {
    await releaseJobLease(ctx, `${key}:${partKey}`, `run:${runId}`);
  }
  const parts = await db.select().from(schema.operationRunParts)
    .where(eq(schema.operationRunParts.runId, runId));
  const pendingParts = parts
    .filter((p) => p.status === "pending").map((p) => p.partKey);
  if (transitioned.length === 0 || pendingParts.length > 0) {
    return { recorded: transitioned.length > 0, finalized: false, pendingParts };
  }
  const sum = (pick: (p: typeof parts[number]) => number | null) =>
    parts.some((p) => pick(p) !== null)
      ? parts.reduce((acc, p) => acc + (pick(p) ?? 0), 0)
      : null;
  const allOk = parts.every((p) => p.status === "succeeded");
  const anyOk = parts.some((p) => p.status === "succeeded");
  const failedErrors = parts
    .filter((p) => p.status === "failed" && p.error)
    .map((p) => `${p.partKey}: ${p.error}`);
  const finish = await finishOwnedOperationRun(ctx, runId, key, anyOk, {
    summary: parts.map((p) => p.summary).filter(Boolean).join(" · ").slice(0, 400)
      || opts.summary,
    inserted: sum((p) => p.inserted),
    updated: sum((p) => p.updated),
    excluded: sum((p) => p.excluded),
    error: allOk ? null : (failedErrors.join(" | ").slice(0, 500) || opts.error || null),
    detail: {
      parts: parts.map((p) => ({
        partKey: p.partKey, status: p.status,
        inserted: p.inserted, updated: p.updated, excluded: p.excluded,
      })),
    },
    cleanError: opts.cleanError,
  });
  return { recorded: true, finalized: finish.finished, pendingParts: [] };
}

/** Count of runs still marked running (diagnostics/tests). */
export async function countRunningRuns(ctx: Ctx, key: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .select({ n: sql<number>`COUNT(*)` }).from(schema.operationRuns)
    .where(and(
      eq(schema.operationRuns.jobKey, key),
      eq(schema.operationRuns.status, "running"),
    ));
  return rows[0]?.n ?? 0;
}

/**
 * Standalone-start guard: claim the channel, or mark the just-created
 * run blocked (duplicate collection already in flight) so the caller
 * skips spawning an agent task whose callback would be rejected.
 */
export async function claimStandalonePartOrBlock(
  ctx: Ctx, key: string, partKey: string, runId: number, ttlMs: number,
): Promise<boolean> {
  if (await claimRunPartChannel(ctx, key, partKey, runId, ttlMs)) return true;
  await ctx.db<typeof schema>().update(schema.operationRuns).set({
    status: "blocked", finishedAt: new Date(),
    summary: "같은 수집 채널이 이미 실행 중이라 중복 시작을 건너뜀",
  }).where(and(
    eq(schema.operationRuns.id, runId),
    eq(schema.operationRuns.status, "running"),
  ));
  await releaseJobLease(ctx, key, `run:${runId}`);
  return false;
}
