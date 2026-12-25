// Actual-store persistence status + snapshot warming (regression
// bundle 2026-12-24). The structure-remediation audit found the P1-3
// snapshot cache empty (0 rows) and no P1-4 server-canonical shell
// state in the real store: both had only been sandbox-verified, and
// nothing in the product showed whether they had ever landed. This
// module makes that state visible in operations (getOperations
// .persistence) and provides warmAnalysisSnapshots, which runs the
// two snapshot-cached computations once so their payloads are really
// stored (also declared as the post-submit action for this edit).
// It deliberately does NOT create shell state: a synthetic default
// would win over the client's pre-P1-4 localStorage cache and defeat
// its one-time migration. Shell state is created by the first real
// navigation save; operations shows exists=false until then.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import {
  DASHBOARD_SNAPSHOT_KEY, getOrComputeSnapshot, loadSnapshotStatus,
  withSnapshotMaterialization, type SnapshotStatus,
} from "./snapshot-cache";
import { warmReadModels } from "./read-models";
import { dashboardDataVersion } from "./data-version";
import { loadDashboardPayload } from "./dashboard-data";
import { loadStoredShellState } from "./shell-state";
import { createTerminalActions } from "./terminal";
import { createPractitionerMarketActions } from "./practitioner";

export interface PersistenceStatus {
  snapshots: SnapshotStatus[];
  shellState: {
    exists: boolean;
    version: number | null;
    updatedAt: string | null;
    screen: string | null;
  };
}

export async function loadPersistenceStatus(ctx: Ctx): Promise<PersistenceStatus> {
  const [snapshots, shell] = await Promise.all([
    loadSnapshotStatus(ctx),
    loadStoredShellState(ctx),
  ]);
  return {
    snapshots,
    shellState: {
      exists: shell !== null,
      version: shell?.version ?? null,
      updatedAt: shell?.updatedAt ?? null,
      screen: shell?.screen ?? null,
    },
  };
}

const snapshotStatusSchema = z.object({
  cacheKey: z.string(),
  labelKo: z.string(),
  exists: z.boolean(),
  computedAt: z.string().nullable(),
  payloadBytes: z.number().nullable(),
  fingerprintMatches: z.boolean(),
  ageMinutes: z.number().nullable(),
  slaMinutes: z.number(),
  slaBreached: z.boolean(),
});

/**
 * Materialize every snapshot read model (stage 2): dashboard,
 * screener and practitioner-market through their handlers inside
 * the materialization context, plus the read-models builders.
 * Called by warmAnalysisSnapshots and by the scheduled ops gate so
 * regeneration is a regular collection-pipeline stage, never a
 * screen-open cost. Per-model failures are isolated.
 */
export async function warmAllSnapshots(ctx: Ctx): Promise<{
  ok: boolean;
  results: { cacheKey: string; ok: boolean; persisted: boolean; error: string | null }[];
}> {
  const results: { cacheKey: string; ok: boolean; persisted: boolean; error: string | null }[] = [];
  const attempt = async (cacheKey: string, run: () => Promise<{ persisted: boolean }>) => {
    try {
      const r = await run();
      results.push({ cacheKey, ok: true, persisted: r.persisted, error: null });
    } catch (error) {
      results.push({ cacheKey, ok: false, persisted: false,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
    }
  };
  await withSnapshotMaterialization(ctx, async () => {
    const version = await dashboardDataVersion(ctx);
    await attempt(DASHBOARD_SNAPSHOT_KEY, () => getOrComputeSnapshot(
      ctx, DASHBOARD_SNAPSHOT_KEY, version,
      async () => (await loadDashboardPayload(ctx, version)).payload));
    await attempt("screener:v1", async () => {
      const r = await createTerminalActions().getScreener.handler(ctx, {
        sector: "", grade: "", minCapB: null, ret1yMin: null, ret1yMax: null,
        volMax: null, opMarginMin: null, roeMin: null, debtRatioMax: null,
        above200Only: false, dtcMin: null, sortKey: "marketCap",
        sortAsc: false, limit: 1, offset: 0,
      });
      return r.snapshot;
    });
    await attempt("practitioner-market:v1", async () => {
      const r = await createPractitionerMarketActions()
        .getPractitionerMarket.handler(ctx, {});
      return r.snapshot;
    });
  });
  results.push(...await warmReadModels(ctx, "all"));
  return { ok: results.every((r) => r.ok && r.persisted), results };
}

export function createPersistenceActions() {
  return {
    warmAnalysisSnapshots: defineAction({
      description:
        "Materializes every snapshot read model (dashboard, news default, indicators, policy, bills, calendar windows, operations summary, screener, practitioner-market) from stored data into analysis_snapshots, then reports the real stored state with age/SLA per snapshot. This is the write path for snapshots; read actions never write. Re-running is harmless: unchanged inputs hit the stored payload. Does not create shell state.",
      request: z.object({}),
      response: z.object({
        ok: z.boolean(),
        snapshots: z.array(snapshotStatusSchema),
        shellState: z.object({
          exists: z.boolean(),
          version: z.number().nullable(),
          updatedAt: z.string().nullable(),
          screen: z.string().nullable(),
        }),
        noteKo: z.string(),
      }),
      async handler(ctx) {
        const warmed = await warmAllSnapshots(ctx);
        const status = await loadPersistenceStatus(ctx);
        const failed = warmed.results.filter((r) => !r.ok || !r.persisted);
        return {
          ok: warmed.ok && status.snapshots.every((s) => s.exists),
          ...status,
          noteKo: failed.length === 0
            ? "모든 읽기 모델 스냅샷이 실제 저장소에 물질화됐습니다. 화면 열기는 저장본만 읽고, 입력이 바뀌면 마지막 정상본+기준시점을 표시하다가 다음 수집 후 재계산됩니다."
            : `일부 스냅샷 물질화에 실패했습니다 (${failed.map((f) => f.cacheKey).join(", ")}). 해당 화면은 마지막 정상본 또는 읽기 전용 계산으로 표시됩니다.`,
        };
      },
    }),
  };
}
