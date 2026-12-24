// P1-1 high-risk action protection: idempotency keys for destructive
// deletes and expensive collection, plus checksum + duplicate
// rejection for the base64 ingest channel.
//
// Semantics:
// - No key supplied: the handler runs exactly as before (scheduled
//   jobs and other existing callers are unchanged), except that
//   base64 ingest derives a payload key and dedupes identical
//   payloads for 30 minutes, which only catches retry/double-trigger
//   duplicates of the same file.
// - Key supplied: the key is claimed atomically in the DB BEFORE the
//   handler body runs (P1 stabilization, 2026-12-25). The claim is a
//   single INSERT ... ON CONFLICT DO UPDATE ... WHERE statement, so
//   two concurrent same-key requests cannot both execute the body:
//   exactly one wins the claim, the other observes the row.
// - Same key + same payload while the winner is still running: the
//   loser is rejected as in-progress (retry later); the body is not
//   executed a second time.
// - Same key + same payload after completion: the stored result is
//   replayed flagged duplicate:true without re-executing.
// - Same key + different payload (or different action): rejected in
//   every state. A key names one intent; reusing it for different
//   content is a caller bug, not a retry.
// - Body failure (throw, or isSuccess=false): the claim is marked
//   failed by its owner, so a later same-key/same-payload retry can
//   reclaim and recover instead of being blocked forever.
// - Expired claim: a claim whose lease expired (owner died) may be
//   taken over atomically. Only the current owner token may write
//   the completed/failed result, so a stale owner's late completion
//   cannot overwrite the new owner's record.
// - Records written before the claim columns existed are
//   status="completed" with a null owner and replay as before.
// Records are pruned after 30 days on write (never in-progress ones).

import { z } from "zod";
import type { Ctx } from "@hatch/space-sdk";
import { and, eq, lt, ne, sql } from "drizzle-orm";
import * as schema from "./schema";

export const idempotencyKeySchema = z.string().trim().min(8).max(160).optional();
export const payloadSha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "payloadSha256은 소문자 16진 SHA-256이어야 합니다")
  .optional();

const RETENTION_MS = 30 * 24 * 3600 * 1000;
export const INGEST_AUTO_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
/**
 * How long a claim may stay in-progress before another same-key
 * request may take it over. Long enough for the most expensive
 * guarded collection/ingest; a live owner that overruns it can still
 * finish (its completion matches on owner token), it just risks a
 * takeover having started a second execution after expiry.
 */
export const IDEMPOTENCY_CLAIM_TTL_MS = 2 * 3600 * 1000;

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface IdempotencyOptions<T> {
  action: string;
  key: string | undefined;
  /** Hashed (JSON) to detect key reuse with different content. */
  payload: unknown;
  /** Precomputed payload hash (base64 ingest hashes the raw bytes). */
  payloadHash?: string;
  /** Duplicate window; undefined = whole retention period. */
  windowMs?: number;
  /** Only successful results are stored/replayed. Default: all. */
  isSuccess?: (result: T) => boolean;
  /** Claim lease override (tests); default IDEMPOTENCY_CLAIM_TTL_MS. */
  claimTtlMs?: number;
}

type ClaimOutcome<T> =
  | { kind: "claimed"; ownerToken: string }
  | { kind: "duplicate"; result: T };

/**
 * Atomically claim `key` for this execution, or report the stored
 * duplicate. Throws on payload conflict and on a live in-progress
 * claim owned by someone else.
 */
async function claimIdempotencyKey<T extends object>(
  ctx: Ctx,
  opts: IdempotencyOptions<T>,
  payloadHash: string,
): Promise<ClaimOutcome<T>> {
  const db = ctx.db<typeof schema>();
  const key = opts.key as string;
  const now = Date.now();
  const ownerToken = `claim:${now}:${Math.random().toString(36).slice(2, 12)}`;
  const leaseExpiresAt = new Date(now + (opts.claimTtlMs ?? IDEMPOTENCY_CLAIM_TTL_MS));
  // A completed record older than the duplicate window (auto-dedupe
  // ingest) may be reclaimed for a fresh execution; a completed
  // record inside the window may not. With no window the cutoff is
  // the epoch, so completed records are never reclaimed this way.
  const windowCutoff = new Date(
    opts.windowMs === undefined ? 0 : now - opts.windowMs,
  );
  const claimed = await db
    .insert(schema.idempotencyRecords)
    .values({
      key,
      action: opts.action,
      payloadHash,
      resultJson: null,
      createdAt: new Date(now),
      status: "in_progress",
      ownerToken,
      leaseExpiresAt,
      updatedAt: new Date(now),
    })
    .onConflictDoUpdate({
      target: schema.idempotencyRecords.key,
      set: {
        status: "in_progress",
        ownerToken,
        leaseExpiresAt,
        resultJson: null,
        updatedAt: new Date(now),
      },
      // Takeover is allowed only for the same action+payload and
      // only from a state that is not a live claim or a replayable
      // completion: failed (recover), expired in-progress (dead
      // owner), or completed outside the duplicate window. SQLite
      // serializes the conflicting write, so exactly one concurrent
      // claimant's UPDATE matches.
      setWhere: and(
        eq(schema.idempotencyRecords.action, opts.action),
        eq(schema.idempotencyRecords.payloadHash, payloadHash),
        sql`(
          ${schema.idempotencyRecords.status} = 'failed'
          OR (${schema.idempotencyRecords.status} = 'in_progress'
              AND ${schema.idempotencyRecords.leaseExpiresAt} IS NOT NULL
              AND ${schema.idempotencyRecords.leaseExpiresAt} < ${now})
          OR (${schema.idempotencyRecords.status} = 'completed'
              AND ${schema.idempotencyRecords.createdAt} < ${windowCutoff.getTime()})
        )`,
      ),
    })
    .returning({ ownerToken: schema.idempotencyRecords.ownerToken });
  if (claimed[0]?.ownerToken === ownerToken) {
    return { kind: "claimed", ownerToken };
  }
  // Someone else holds the row: classify from the stored record.
  const existing = await db
    .select()
    .from(schema.idempotencyRecords)
    .where(eq(schema.idempotencyRecords.key, key))
    .limit(1);
  const prior = existing[0];
  if (!prior) {
    // The row vanished between claim and read (retention prune of a
    // completed record). Retry the claim once rather than executing
    // unguarded.
    return claimIdempotencyKey(ctx, opts, payloadHash);
  }
  if (prior.action !== opts.action || prior.payloadHash !== payloadHash) {
    throw new Error(
      `멱등성 키 "${key}"가 다른 내용으로 이미 사용됐습니다. 새 작업이면 새 키를 사용하세요.`,
    );
  }
  if (prior.status === "completed" && prior.resultJson !== null) {
    return { kind: "duplicate", result: JSON.parse(prior.resultJson) as T };
  }
  if (prior.status === "in_progress") {
    throw new Error(
      `멱등성 키 "${key}"의 작업이 이미 진행 중입니다. 완료 후 같은 키로 다시 호출하면 저장된 결과를 받습니다.`,
    );
  }
  // status=failed but the takeover did not match: a concurrent
  // retry claimed it first and is now in progress (or finished).
  throw new Error(
    `멱등성 키 "${key}"의 작업이 이미 진행 중입니다. 완료 후 같은 키로 다시 호출하면 저장된 결과를 받습니다.`,
  );
}

export async function withIdempotency<T extends object>(
  ctx: Ctx,
  opts: IdempotencyOptions<T>,
  run: () => Promise<T>,
): Promise<T & { duplicate?: boolean }> {
  if (!opts.key) return run();
  const db = ctx.db<typeof schema>();
  const payloadHash =
    opts.payloadHash ?? (await sha256Hex(JSON.stringify(opts.payload) ?? "null"));
  const claim = await claimIdempotencyKey(ctx, opts, payloadHash);
  if (claim.kind === "duplicate") {
    return { ...claim.result, duplicate: true };
  }
  const { ownerToken } = claim;
  const settle = async (status: "completed" | "failed", resultJson: string | null) => {
    const now = new Date();
    const updated = await db
      .update(schema.idempotencyRecords)
      .set({
        status,
        resultJson,
        // createdAt is the completion time the duplicate window and
        // retention prune measure from (legacy semantics).
        ...(status === "completed" ? { createdAt: now } : {}),
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(and(
        eq(schema.idempotencyRecords.key, opts.key as string),
        eq(schema.idempotencyRecords.ownerToken, ownerToken),
        eq(schema.idempotencyRecords.status, "in_progress"),
      ))
      .returning({ key: schema.idempotencyRecords.key });
    return updated.length > 0;
  };
  let result: T;
  try {
    result = await run();
  } catch (error) {
    // Mark failed (owner-only) so a same-key retry can recover; if
    // the claim was taken over meanwhile this matches no row and
    // the new owner's record is left untouched.
    await settle("failed", null).catch(() => undefined);
    throw error;
  }
  const success = opts.isSuccess?.(result) ?? true;
  const settled = await settle(
    success ? "completed" : "failed",
    success ? JSON.stringify(result) : null,
  );
  if (!settled) {
    // Our claim expired and another execution took the key over;
    // its record must not be overwritten by this stale result.
    throw new Error(
      `멱등성 키 "${opts.key}"의 선점이 만료돼 다른 실행이 이어받았습니다. 이 실행의 결과는 저장되지 않았습니다. 같은 키로 다시 호출해 이어받은 실행의 결과를 확인하세요.`,
    );
  }
  if (success) {
    await db
      .delete(schema.idempotencyRecords)
      .where(and(
        lt(schema.idempotencyRecords.createdAt, new Date(Date.now() - RETENTION_MS)),
        ne(schema.idempotencyRecords.status, "in_progress"),
      ))
      .catch(() => undefined);
  }
  return result;
}

/**
 * Base64 ingest guard: verifies the optional caller checksum against
 * the decoded payload bytes, then dedupes by explicit key (whole
 * retention) or by payload-derived key (30-minute window).
 */
export async function withIngestGuard<T extends { result: { ok: boolean } } | { ok: boolean }>(
  ctx: Ctx,
  action: string,
  args: { payloadBase64: string; payloadSha256?: string; idempotencyKey?: string },
  run: () => Promise<T>,
): Promise<T & { duplicate?: boolean }> {
  const bytes = Buffer.from(args.payloadBase64, "base64");
  const payloadHash = await sha256Hex(new Uint8Array(bytes));
  if (args.payloadSha256 && args.payloadSha256 !== payloadHash) {
    throw new Error(
      "payload 체크섬(SHA-256)이 전송된 내용과 일치하지 않아 주입을 거부했습니다. 파일을 다시 수집해 보내세요.",
    );
  }
  return withIdempotency(
    ctx,
    {
      action,
      key: args.idempotencyKey ?? `auto:${action}:${payloadHash}`,
      payload: null,
      payloadHash,
      windowMs: args.idempotencyKey ? undefined : INGEST_AUTO_DEDUPE_WINDOW_MS,
      isSuccess: (r) => ("result" in r ? r.result.ok : r.ok),
    },
    run,
  );
}
