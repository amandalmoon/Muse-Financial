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
// - Key supplied and unseen: run, then store the result (successful
//   results only, so a failed attempt can be retried with the key).
// - Key supplied, same payload: return the stored result flagged
//   duplicate:true without re-executing.
// - Key supplied, different payload: reject. A key names one intent;
//   reusing it for different content is a caller bug, not a retry.
// Records are pruned after 30 days on write.

import { z, type Ctx } from "@hatch/space-sdk";
import { eq, lt } from "drizzle-orm";
import * as schema from "./schema";

export const idempotencyKeySchema = z.string().trim().min(8).max(160).optional();
export const payloadSha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "payloadSha256은 소문자 16진 SHA-256이어야 합니다")
  .optional();

const RETENTION_MS = 30 * 24 * 3600 * 1000;
export const INGEST_AUTO_DEDUPE_WINDOW_MS = 30 * 60 * 1000;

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
  const existing = await db
    .select()
    .from(schema.idempotencyRecords)
    .where(eq(schema.idempotencyRecords.key, opts.key))
    .limit(1);
  const prior = existing[0];
  if (prior) {
    if (prior.action !== opts.action || prior.payloadHash !== payloadHash) {
      throw new Error(
        `멱등성 키 "${opts.key}"가 다른 내용으로 이미 사용됐습니다. 새 작업이면 새 키를 사용하세요.`,
      );
    }
    const withinWindow =
      opts.windowMs === undefined ||
      Date.now() - prior.createdAt.getTime() < opts.windowMs;
    if (withinWindow) {
      return { ...(JSON.parse(prior.resultJson) as T), duplicate: true };
    }
  }
  const result = await run();
  if (opts.isSuccess?.(result) ?? true) {
    const now = new Date();
    await db
      .insert(schema.idempotencyRecords)
      .values({
        key: opts.key,
        action: opts.action,
        payloadHash,
        resultJson: JSON.stringify(result),
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: schema.idempotencyRecords.key,
        set: { resultJson: JSON.stringify(result), createdAt: now },
      });
    await db
      .delete(schema.idempotencyRecords)
      .where(lt(schema.idempotencyRecords.createdAt, new Date(Date.now() - RETENTION_MS)))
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
