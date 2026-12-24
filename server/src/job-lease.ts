// Job lease + heartbeat (structure remediation P0-3).
//
// Before this, duplicate-run protection was a read-then-start check
// on the latest operation_runs row: two concurrent gate checks could
// both pass, and a "running" run gave no way to tell a live long
// collection from a dead one until the job timeout elapsed.
//
// Now the gate atomically claims a short starting lease
// (lease_owner="starting:<...>"), startOperationRun extends it to
// the job timeout as "run:<id>", progress steps move heartbeat_at,
// and finishing releases it. A lease that expired — or whose
// heartbeat is older than the job timeout — marks a dead execution
// that the next gate may close and resume. The same rows carry the
// free-data collector lease ("free-data") and per-source gate state
// ("freedata:<source>".last_success_at), replacing the settings
// timestamps that used to hide freedata state from operations.

import type { Ctx } from "@hatch/space-sdk";
import { and, eq, isNull, like, lt, or } from "drizzle-orm";
import * as schema from "./schema";

export type JobStateRow = typeof schema.operationJobState.$inferSelect;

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
 * is held, the held lease expired, or its heartbeat is older than
 * the TTL (dead execution). Returns the owner token, or null when
 * another execution holds the lease.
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
        lt(schema.operationJobState.heartbeatAt, new Date(now - ttlMs)),
      ),
    ))
    .returning({ jobKey: schema.operationJobState.jobKey });
  return claimed.length > 0 ? owner : null;
}

/**
 * Hand the gate's starting lease to the started run and extend it to
 * the job timeout. Never steals an active lease owned by another
 * run (a manual refresh overlapping a scheduled run keeps the
 * scheduled run's lease; its own finish then releases nothing).
 */
export async function extendJobLeaseToRun(
  ctx: Ctx, key: string, runId: number, ttlMs: number,
): Promise<void> {
  const now = Date.now();
  await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({
      leaseOwner: `run:${runId}`,
      leaseExpiresAt: new Date(now + ttlMs),
      heartbeatAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(and(
      eq(schema.operationJobState.jobKey, key),
      or(
        isNull(schema.operationJobState.leaseOwner),
        like(schema.operationJobState.leaseOwner, "starting:%"),
        eq(schema.operationJobState.leaseOwner, `run:${runId}`),
        lt(schema.operationJobState.leaseExpiresAt, new Date(now)),
      ),
    ));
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
