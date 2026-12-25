// P2-4 observability & recovery (structure remediation plan, last
// stage): action latency telemetry, client error reporting, log
// retention caps, and the backup/restore procedure with drill
// records.
//
// Latency is measured on the client (client/src/api.ts wraps every
// action call) because that is the latency the user feels, and it
// covers every published action without touching 140 handlers.
// Scheduled collection runs have no client; their durations already
// live in operation_runs. Telemetry/error rows are operational logs,
// not data: retention prunes them (and the older fetch/provider/
// operation logs) on the caps below. Data tables and the frozen
// research records are never pruned.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { sha256Hex } from "./idempotency";
import { invalidate } from "./invalidate";
import { appendVerificationRun } from "./ops-verification";
import { isNonOwnerViewer } from "./viewer";
import { loadSnapshotStatus } from "./snapshot-cache";

const DAY_MS = 24 * 60 * 60 * 1000;

export const RETENTION_POLICY = [
  { table: "action_telemetry", labelKo: "액션 지연 텔레메트리", days: 14, maxRows: 50_000 },
  { table: "client_error_reports", labelKo: "클라이언트 오류 보고", days: 30, maxRows: 1_000 },
  { table: "fetch_logs", labelKo: "SEC 호출 로그", days: 90, maxRows: null },
  { table: "provider_logs", labelKo: "제공처 호출 로그", days: 90, maxRows: null },
  { table: "operation_runs", labelKo: "수집 실행 기록(실행 중 제외)", days: 180, maxRows: null },
  { table: "idempotency_records", labelKo: "멱등성 기록", days: 30, maxRows: null },
] as const;

const PRUNE_AT_KEY = "obs_last_prune_at";
const PRUNE_RESULT_KEY = "obs_last_prune_result";
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

async function countRows(ctx: Ctx, table: string): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db.all<{ n: number }>(
    sql.raw(`SELECT COUNT(*) AS n FROM ${table}`),
  );
  return Number(rows[0]?.n ?? 0);
}

export interface PruneResult {
  prunedAt: string;
  deleted: { table: string; labelKo: string; deleted: number; remaining: number }[];
  totalDeleted: number;
}

/** Apply RETENTION_POLICY. Only log tables; never data/frozen rows. */
export async function pruneObservabilityLogs(ctx: Ctx): Promise<PruneResult> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const deleted: PruneResult["deleted"] = [];
  for (const policy of RETENTION_POLICY) {
    const before = await countRows(ctx, policy.table);
    const cutoff = now - policy.days * DAY_MS;
    if (policy.table === "action_telemetry") {
      await db.run(sql`DELETE FROM action_telemetry WHERE recorded_at < ${cutoff}`);
      await db.run(sql.raw(
        `DELETE FROM action_telemetry WHERE id NOT IN ` +
        `(SELECT id FROM action_telemetry ORDER BY recorded_at DESC, id DESC LIMIT ${policy.maxRows})`,
      ));
    } else if (policy.table === "client_error_reports") {
      await db.run(sql`DELETE FROM client_error_reports WHERE last_seen_at < ${cutoff}`);
      await db.run(sql.raw(
        `DELETE FROM client_error_reports WHERE id NOT IN ` +
        `(SELECT id FROM client_error_reports ORDER BY last_seen_at DESC, id DESC LIMIT ${policy.maxRows})`,
      ));
    } else if (policy.table === "fetch_logs" || policy.table === "provider_logs") {
      await db.run(sql.raw(`DELETE FROM ${policy.table} WHERE called_at < ${cutoff}`));
    } else if (policy.table === "operation_runs") {
      await db.run(sql`
        DELETE FROM operation_runs
        WHERE started_at < ${cutoff} AND status != 'running'`);
    } else if (policy.table === "idempotency_records") {
      // Never prune a live claim: deleting it would let a concurrent
      // same-key request claim and execute the body a second time.
      await db.run(sql`DELETE FROM idempotency_records WHERE created_at < ${cutoff} AND status != 'in_progress'`);
    }
    const remaining = await countRows(ctx, policy.table);
    deleted.push({
      table: policy.table, labelKo: policy.labelKo,
      deleted: Math.max(0, before - remaining), remaining,
    });
  }
  const result: PruneResult = {
    prunedAt: new Date(now).toISOString(),
    deleted,
    totalDeleted: deleted.reduce((sum, row) => sum + row.deleted, 0),
  };
  await db.insert(schema.settings)
    .values([
      { key: PRUNE_AT_KEY, value: String(now) },
      { key: PRUNE_RESULT_KEY, value: JSON.stringify(result) },
    ])
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value: sql`excluded.value` },
    });
  return result;
}

/** Hourly opportunistic prune, piggybacked on telemetry reports. */
async function maybePrune(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const row = await db.select().from(schema.settings)
    .where(eq(schema.settings.key, PRUNE_AT_KEY)).get();
  const last = row ? Number(row.value) : 0;
  if (Date.now() - last < PRUNE_INTERVAL_MS) return;
  await pruneObservabilityLogs(ctx);
}

const BACKUP_PROCEDURE_KO = [
  "백업: 매일 04:15(KST) fm-db-drive-backup-daily 작업이 운영 DB의 일관 스냅샷을 만들어 integrity_check 후 zstd 압축·SHA-256·매니페스트와 함께 Google Drive 비공개 폴더 'Financial Monitor Backups'에 올립니다. 기존 백업은 덮어쓰거나 삭제하지 않습니다.",
  "복원 1단계 — 백업 선택: Drive 폴더에서 복원할 날짜의 압축 파일과 매니페스트를 내려받고, SHA-256이 매니페스트와 일치하는지 확인합니다.",
  "복원 2단계 — 검증: 압축을 풀어 별도 위치에서 SQLite integrity_check를 실행하고, 주요 테이블 행수가 매니페스트와 맞는지 대조합니다. 운영 DB를 바로 덮지 않습니다.",
  "복원 3단계 — 교체: 검증이 끝난 파일만 운영 DB 위치(app.db)로 교체하고, 수집 작업 10개가 정상 재개되는지와 운영 화면의 최신성 표시를 확인합니다.",
  "복원 4단계 — 기록: 아래 복원 훈련 기록에 백업 날짜·결과·특이사항을 남깁니다. 훈련은 분기 1회, 실제 교체 없이 1·2단계까지 수행하는 것을 기본으로 합니다.",
];

const telemetrySample = z.object({
  action: z.string().trim().regex(/^[a-z][A-Za-z0-9]{0,63}$/),
  durationMs: z.number().int().min(0).max(600_000),
  ok: z.boolean(),
});

const pruneResultSchema = z.object({
  prunedAt: z.string(),
  totalDeleted: z.number(),
  deleted: z.array(z.object({
    table: z.string(), labelKo: z.string(),
    deleted: z.number(), remaining: z.number(),
  })),
});

export function createObservabilityActions() {
  return {
    reportActionTelemetry: defineAction({
      description:
        "Records a batch of client-measured action latencies (action name, duration ms, success) for the operations observability section, and applies log retention caps at most hourly. Stores no arguments or payloads.",
      request: z.object({ samples: z.array(telemetrySample).min(1).max(100) }),
      response: z.object({ ok: z.literal(true), recorded: z.number() }),
      async handler(ctx, args) {
        // Shared viewers' page loads must not write owner logs
        // (view access rejects the write; the client drops it
        // silently either way, so answer as a clean no-op).
        if (isNonOwnerViewer(ctx)) return { ok: true as const, recorded: 0 };
        const db = ctx.db<typeof schema>();
        const now = new Date();
        await db.insert(schema.actionTelemetry).values(
          args.samples.map((sample) => ({
            action: sample.action,
            durationMs: sample.durationMs,
            ok: sample.ok,
            recordedAt: now,
          })),
        );
        try {
          await maybePrune(ctx);
        } catch {
          // Retention is housekeeping; a prune failure must not fail
          // the telemetry report (or the screen that sent it).
        }
        return { ok: true as const, recorded: args.samples.length };
      },
    }),

    reportClientError: defineAction({
      description:
        "Records a client-side error (render/window/unhandled rejection/mount) with message, truncated stack and screen hash, deduplicated by fingerprint with an occurrence count. Shown in the operations observability section.",
      request: z.object({
        kind: z.enum(["render", "window", "unhandledrejection", "mount"]),
        message: z.string().trim().min(1).max(500),
        stack: z.string().max(4000).optional(),
        screen: z.string().max(200).optional(),
      }),
      response: z.object({ ok: z.literal(true) }),
      async handler(ctx, args) {
        if (isNonOwnerViewer(ctx)) return { ok: true as const };
        const db = ctx.db<typeof schema>();
        const fingerprint = await sha256Hex(
          `${args.kind}\n${args.message}\n${args.screen ?? ""}`,
        );
        const now = new Date();
        await db.insert(schema.clientErrorReports).values({
          fingerprint,
          kind: args.kind,
          message: args.message,
          stack: args.stack ?? null,
          screen: args.screen ?? null,
          occurrences: 1,
          firstSeenAt: now,
          lastSeenAt: now,
        }).onConflictDoUpdate({
          target: schema.clientErrorReports.fingerprint,
          set: {
            occurrences: sql`${schema.clientErrorReports.occurrences} + 1`,
            lastSeenAt: now,
            stack: args.stack ?? null,
          },
        });
        return { ok: true as const };
      },
    }),

    getObservability: defineAction({
      description:
        "Returns P2-4 observability state plus stage-5 SLO (snapshot age/SLA, collection delay, 24h action latency p95/error rate, client errors by screen, threshold alerts from measured rows only): per-action client latency aggregates (7 days), recent client error reports, log retention policy with current row counts and last prune, backup/restore procedure, and restore drill records. Reads only local storage.",
      request: z.object({}),
      response: z.object({
        telemetry: z.array(z.object({
          action: z.string(), samples: z.number(), errors: z.number(),
          avgMs: z.number(), maxMs: z.number(), lastAt: z.string().nullable(),
        })),
        telemetryTotal7d: z.number(),
        clientErrors: z.array(z.object({
          kind: z.string(), message: z.string(), screen: z.string().nullable(),
          occurrences: z.number(), firstSeenAt: z.string(), lastSeenAt: z.string(),
        })),
        retention: z.array(z.object({
          table: z.string(), labelKo: z.string(), days: z.number(),
          maxRows: z.number().nullable(), rows: z.number(),
        })),
        lastPrune: pruneResultSchema.nullable(),
        backupProcedureKo: z.array(z.string()),
        restoreDrills: z.array(z.object({
          id: z.number(), backupDate: z.string(), result: z.string(),
          note: z.string().nullable(), recordedAt: z.string(),
        })),
        // Stage 5 SLO: snapshot age vs SLA, collection delay,
        // action latency/error rate, client errors by screen, and
        // threshold alerts derived only from measured rows.
        slo: z.object({
          snapshots: z.array(z.object({
            cacheKey: z.string(), labelKo: z.string(), exists: z.boolean(),
            computedAt: z.string().nullable(), ageMinutes: z.number().nullable(),
            slaMinutes: z.number(), slaBreached: z.boolean(),
            fingerprintMatches: z.boolean(),
          })),
          collection: z.array(z.object({
            jobKey: z.string(), enabled: z.boolean(), autoPaused: z.boolean(),
            consecutiveFailures: z.number(),
            lastSuccessAt: z.string().nullable(),
            successAgeMinutes: z.number().nullable(),
          })),
          telemetry24h: z.object({
            samples: z.number(), errors: z.number(),
            errorRatePct: z.number().nullable(), p95Ms: z.number().nullable(),
          }),
          clientErrors24h: z.array(z.object({
            screen: z.string(), occurrences: z.number(),
          })),
          alerts: z.array(z.object({
            kind: z.string(), labelKo: z.string(), detailKo: z.string(),
          })),
          baselineKo: z.string(),
        }),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const since7d = Date.now() - 7 * DAY_MS;
        const telemetry = await db.all<{
          action: string; samples: number; errors: number;
          avg_ms: number; max_ms: number; last_at: number | null;
        }>(sql`
          SELECT action, COUNT(*) AS samples,
            SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
            AVG(duration_ms) AS avg_ms, MAX(duration_ms) AS max_ms,
            MAX(recorded_at) AS last_at
          FROM action_telemetry WHERE recorded_at >= ${since7d}
          GROUP BY action ORDER BY samples DESC LIMIT 30`);
        const clientErrors = await db.select().from(schema.clientErrorReports)
          .orderBy(desc(schema.clientErrorReports.lastSeenAt)).limit(20);
        const retention = await Promise.all(RETENTION_POLICY.map(async (policy) => ({
          table: policy.table, labelKo: policy.labelKo, days: policy.days,
          maxRows: policy.maxRows, rows: await countRows(ctx, policy.table),
        })));
        const pruneRow = await db.select().from(schema.settings)
          .where(eq(schema.settings.key, PRUNE_RESULT_KEY)).get();
        let lastPrune: PruneResult | null = null;
        if (pruneRow) {
          try {
            lastPrune = pruneResultSchema.parse(JSON.parse(pruneRow.value));
          } catch {
            lastPrune = null;
          }
        }
        const drills = await db.select().from(schema.restoreDrills)
          .orderBy(desc(schema.restoreDrills.recordedAt)).limit(10);
        const [snapshots, jobStates, telemetry24hRows, durations, errors24h] =
          await Promise.all([
            loadSnapshotStatus(ctx),
            db.select().from(schema.operationJobState),
            db.all<{ samples: number; errors: number }>(sql`
              SELECT COUNT(*) AS samples,
                coalesce(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors
              FROM action_telemetry WHERE recorded_at >= ${Date.now() - DAY_MS}`),
            db.all<{ duration_ms: number }>(sql`
              SELECT duration_ms FROM action_telemetry
              WHERE recorded_at >= ${Date.now() - DAY_MS}
              ORDER BY duration_ms ASC LIMIT 5000`),
            db.all<{ screen: string | null; occurrences: number }>(sql`
              SELECT screen, SUM(occurrences) AS occurrences
              FROM client_error_reports WHERE last_seen_at >= ${Date.now() - DAY_MS}
              GROUP BY screen ORDER BY occurrences DESC LIMIT 10`),
          ]);
        const samples24h = Number(telemetry24hRows[0]?.samples ?? 0);
        const errorsCount24h = Number(telemetry24hRows[0]?.errors ?? 0);
        const p95Ms = durations.length
          ? Number(durations[Math.min(durations.length - 1,
              Math.floor(durations.length * 0.95))]?.duration_ms ?? 0)
          : null;
        const sloAlerts: { kind: string; labelKo: string; detailKo: string }[] = [];
        for (const snap of snapshots) {
          if (snap.slaBreached) {
            sloAlerts.push({
              kind: "snapshot-age", labelKo: snap.labelKo,
              detailKo: snap.exists
                ? `스냅샷 나이 ${snap.ageMinutes}분 > SLA ${snap.slaMinutes}분 (기준시점 ${snap.computedAt})`
                : "스냅샷이 아직 물질화되지 않았습니다 (다음 수집·워밍에서 생성)",
            });
          } else if (!snap.fingerprintMatches) {
            sloAlerts.push({
              kind: "snapshot-stale", labelKo: snap.labelKo,
              detailKo: `입력이 바뀌어 마지막 정상본 표시 중 (기준시점 ${snap.computedAt}, 나이 ${snap.ageMinutes}분)`,
            });
          }
        }
        for (const job of jobStates) {
          if (job.autoPaused || job.consecutiveFailures >= 3) {
            sloAlerts.push({
              kind: "collection", labelKo: job.jobKey,
              detailKo: `연속 실패 ${job.consecutiveFailures}회${job.autoPaused ? " · 자동 일시 중지" : ""} · 마지막 성공 ${job.lastSuccessAt?.toISOString() ?? "없음"}`,
            });
          }
        }
        if (samples24h >= 20 && errorsCount24h / samples24h > 0.05) {
          sloAlerts.push({
            kind: "telemetry-error-rate", labelKo: "액션 오류율",
            detailKo: `최근 24시간 ${samples24h}표본 중 실패 ${errorsCount24h}건 (${(errorsCount24h / samples24h * 100).toFixed(1)}% > 5%)`,
          });
        }
        const clientErrorTotal24h = errors24h.reduce(
          (sum, row) => sum + Number(row.occurrences ?? 0), 0);
        if (clientErrorTotal24h > 0) {
          sloAlerts.push({
            kind: "client-errors", labelKo: "클라이언트 오류",
            detailKo: `최근 24시간 ${clientErrorTotal24h}회 보고 (화면별 집계는 아래 표)`,
          });
        }
        return {
          telemetry: telemetry.map((row) => ({
            action: row.action,
            samples: Number(row.samples),
            errors: Number(row.errors ?? 0),
            avgMs: Math.round(Number(row.avg_ms ?? 0)),
            maxMs: Number(row.max_ms ?? 0),
            lastAt: row.last_at ? new Date(Number(row.last_at)).toISOString() : null,
          })),
          telemetryTotal7d: telemetry.reduce((sum, row) => sum + Number(row.samples), 0),
          clientErrors: clientErrors.map((row) => ({
            kind: row.kind, message: row.message, screen: row.screen,
            occurrences: row.occurrences,
            firstSeenAt: row.firstSeenAt.toISOString(),
            lastSeenAt: row.lastSeenAt.toISOString(),
          })),
          retention,
          lastPrune,
          backupProcedureKo: BACKUP_PROCEDURE_KO,
          restoreDrills: drills.map((row) => ({
            id: row.id, backupDate: row.backupDate, result: row.result,
            note: row.note, recordedAt: row.recordedAt.toISOString(),
          })),
          slo: {
            snapshots: snapshots.map((snap) => ({
              cacheKey: snap.cacheKey, labelKo: snap.labelKo, exists: snap.exists,
              computedAt: snap.computedAt, ageMinutes: snap.ageMinutes,
              slaMinutes: snap.slaMinutes, slaBreached: snap.slaBreached,
              fingerprintMatches: snap.fingerprintMatches,
            })),
            collection: jobStates.map((job) => ({
              jobKey: job.jobKey, enabled: job.enabled,
              autoPaused: job.autoPaused,
              consecutiveFailures: job.consecutiveFailures,
              lastSuccessAt: job.lastSuccessAt?.toISOString() ?? null,
              successAgeMinutes: job.lastSuccessAt
                ? Math.max(0, Math.round((Date.now() - job.lastSuccessAt.getTime()) / 60_000))
                : null,
            })).sort((a, b) => a.jobKey.localeCompare(b.jobKey)),
            telemetry24h: {
              samples: samples24h, errors: errorsCount24h,
              errorRatePct: samples24h
                ? Math.round(errorsCount24h / samples24h * 1000) / 10 : null,
              p95Ms,
            },
            clientErrors24h: errors24h.map((row) => ({
              screen: row.screen ?? "(화면 미상)",
              occurrences: Number(row.occurrences ?? 0),
            })),
            alerts: sloAlerts,
            baselineKo: "단계 0 기준선(2026-12-25): 번들 약 1.2MB, 대시보드 약 213KB, getDashboard 체감 평균 2,290ms/최대 8,435ms(58표본), 클라이언트 오류 0건. 배포 완료 조건은 기준선 대비 악화 없음입니다.",
          },
        };
      },
    }),

    runRetentionPrune: defineAction({
      description:
        "Applies the log retention caps now (telemetry 14d, client errors 30d, fetch/provider logs 90d, operation runs 180d excluding running, idempotency 30d) and returns deleted/remaining counts per table. Never touches data tables or frozen research records.",
      request: z.object({}),
      response: pruneResultSchema,
      async handler(ctx) {
        const result = await pruneObservabilityLogs(ctx);
        invalidate(ctx, "operations");
        return result;
      },
    }),

    recordRestoreDrill: defineAction({
      description:
        "Records a backup restore drill: the backup date exercised, result (ok/partial/failed) and an optional note, then automatically re-runs operations verification so the verdict reflects the drill. The drill itself (download, checksum, integrity check) happens outside the artifact per the documented procedure.",
      request: z.object({
        backupDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/),
        result: z.enum(["ok", "partial", "failed"]),
        note: z.string().trim().max(500).optional(),
      }),
      response: z.object({
        ok: z.literal(true), id: z.number(),
        verificationSummary: z.string().nullable(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const inserted = await db.insert(schema.restoreDrills).values({
          backupDate: args.backupDate,
          result: args.result,
          note: args.note?.trim() ? args.note.trim() : null,
          recordedAt: new Date(),
        }).returning({ id: schema.restoreDrills.id });
        invalidate(ctx, "operations");
        // Auto re-verify so the operations verdict reflects the new
        // drill record instead of staying stale (stage 1). A
        // verification failure never undoes the drill record.
        let verificationSummary: string | null = null;
        try {
          const run = await appendVerificationRun(ctx, "restore-drill", false);
          verificationSummary = run.summary;
        } catch {
          verificationSummary = null;
        }
        return {
          ok: true as const, id: inserted[0]?.id ?? 0, verificationSummary,
        };
      },
    }),
  };
}
