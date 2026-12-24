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
  type SnapshotStatus,
} from "./snapshot-cache";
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
});

export function createPersistenceActions() {
  return {
    warmAnalysisSnapshots: defineAction({
      description:
        "Runs the three snapshot-cached computations (home dashboard payload, screener per-stock metrics, practitioner-market breadth/factors) once from stored data so their payloads are actually stored in analysis_snapshots, then reports the real stored state of the snapshots and of the server-canonical shell state. Re-running is harmless: unchanged inputs hit the cache. Does not create shell state (that is the first real navigation save, so the client's localStorage migration is not defeated).",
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
        const dashboardVersion = await dashboardDataVersion(ctx);
        const dashboard = await getOrComputeSnapshot(
          ctx, DASHBOARD_SNAPSHOT_KEY, dashboardVersion,
          async () => (await loadDashboardPayload(ctx, dashboardVersion)).payload,
        );
        const screener = await createTerminalActions().getScreener.handler(ctx, {
          sector: "", grade: "", minCapB: null, ret1yMin: null, ret1yMax: null,
          volMax: null, opMarginMin: null, roeMin: null, debtRatioMax: null,
          above200Only: false, dtcMin: null, sortKey: "marketCap",
          sortAsc: false, limit: 1, offset: 0,
        });
        const practitioner = await createPractitionerMarketActions()
          .getPractitionerMarket.handler(ctx, {});
        const status = await loadPersistenceStatus(ctx);
        const persisted = dashboard.persisted && screener.snapshot.persisted
          && practitioner.snapshot.persisted;
        return {
          ok: persisted && status.snapshots.every((s) => s.exists),
          ...status,
          noteKo: persisted
            ? "스냅샷이 실제 저장소에 저장됐습니다. 입력이 바뀌면 다음 화면 열기에서 재계산됩니다."
            : "스냅샷 저장에 실패했습니다. 계산값은 표시되지만 캐시는 비어 있어 매번 재계산됩니다.",
        };
      },
    }),
  };
}
