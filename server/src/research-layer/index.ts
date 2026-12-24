// P2-3 frozen research layer boundary (server).
//
// The institute / intelligence / agent / empirical layer was frozen on
// 2026-12-17: no new features, records preserved, manual invocation
// only. This module is the single entry point the core may import.
// Core code must not import the layer's internal files directly;
// scripts/check.mjs enforces that direction, and
// scripts/check-research.mjs (bun run check:research) validates the
// layer's own invariants separately so the core build gate does not
// scan ~9,700 lines of frozen code on every build. Typechecking still
// covers the layer through this import, and the single-bundle
// platform still ships it — isolation here is a module/check/backup
// accounting boundary, not a separate deployment. Records are never
// deleted; the pilot stays incomplete (29/30 cells in the production
// store at freeze time) and component contribution stays unmeasured
// until a complete frozen round exists.
import { defineAction, z } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { PILOT_RUN_LABEL, createAgentActions } from "./agent";
import { createEmpiricalActions } from "./empirical";
import { createInstituteActions } from "./institute";
import { createIntelligenceActions } from "./intelligence";

/** Tables owned by the frozen layer. The daily DB backup includes
 * them for preservation; this manifest is the accounting unit that
 * lets backup/restore and the operations screen attribute their cost
 * separately from core tables. */
export const FROZEN_RESEARCH_TABLES = [
  { name: "institute_runs", labelKo: "기관 연구 엔진 실행" },
  { name: "research_hypotheses", labelKo: "가설" },
  { name: "research_forecasts", labelKo: "전망" },
  { name: "research_experience", labelKo: "경험 기록" },
  { name: "research_questions", labelKo: "연구 질문" },
  { name: "benchmark_problems", labelKo: "벤치마크 문제" },
  { name: "benchmark_experiments", labelKo: "동결 실험 회차" },
  { name: "benchmark_runs", labelKo: "벤치마크 셀" },
  { name: "research_improvement_candidates", labelKo: "개선 후보" },
  { name: "research_agent_runs", labelKo: "연구 에이전트 실행" },
  { name: "research_versions", labelKo: "연구 버전" },
  { name: "intelligence_audits", labelKo: "지능 감사" },
  { name: "empirical_experiments", labelKo: "실증 실험" },
  { name: "empirical_cells", labelKo: "실증 셀" },
  { name: "empirical_reviews", labelKo: "실증 검토" },
  { name: "empirical_reports", labelKo: "실증 보고서" },
] as const;

/** Every action the frozen layer publishes. check-research.mjs keeps
 * this list, the defineAction sites, and the P1-1 catalog in step. */
export const FROZEN_RESEARCH_ACTIONS = [
  "getInstituteWorkspace", "runInstituteEngine", "addHypothesis",
  "updateHypothesis", "addForecast", "recordForecastActual",
  "getIntelligenceWorkspace", "runIntelligenceAudit", "searchExperience",
  "addExperience", "updateResearchQuestion", "addBenchmarkProblem",
  "recordBenchmarkRun",
  "listResearchTools", "runResearchTool", "runResearchAgent",
  "getAgentRuns", "discoverHypotheses", "runReproductionTests",
  "prepareBenchmarkSet", "startBenchmarkExperiment", "runBenchmarkCell",
  "runBenchmarkExperiment", "runBenchmarkPilot",
  "updateImprovementCandidate", "getResearchVersions",
  "getEmpiricalWorkspace", "runEmpiricalStage",
  "completeEmpiricalResearch", "ingestEmpiricalCompletion",
  "getFrozenResearchStatus",
] as const;

const frozenStatusResponse = z.object({
  boundary: z.object({
    serverFiles: z.array(z.string()),
    clientFiles: z.array(z.string()),
    actionCount: z.number(),
    scheduledCallers: z.number(),
    noteKo: z.string(),
  }),
  tables: z.array(z.object({
    name: z.string(),
    labelKo: z.string(),
    rows: z.number(),
  })),
  totalRows: z.number(),
  pilot: z.object({
    runLabel: z.string(),
    found: z.boolean(),
    status: z.string().nullable(),
    completedCells: z.number(),
    expectedCells: z.number(),
    missingCells: z.array(z.string()),
    contributionKo: z.string(),
  }),
});

export function createFrozenResearchActions() {
  return {
    ...createInstituteActions(),
    ...createIntelligenceActions(),
    ...createAgentActions(),
    ...createEmpiricalActions(),
    getFrozenResearchStatus: defineAction({
      description:
        "Returns the frozen research layer boundary status (P2-3): module files, published action count, per-table stored row counts for backup accounting, and the live pilot completeness with component contribution stated as unmeasured while the frozen round is incomplete. Reads stored records only; never runs research.",
      request: z.object({}),
      response: frozenStatusResponse,
      async handler(ctx): Promise<z.infer<typeof frozenStatusResponse>> {
        const db = ctx.db<typeof schema>();
        const tables = [];
        for (const table of FROZEN_RESEARCH_TABLES) {
          // Table names come from the manifest constant above, never
          // from request input.
          const rows = await db.all<{ n: number }>(
            sql.raw(`SELECT COUNT(*) AS n FROM ${table.name}`),
          );
          tables.push({
            name: table.name,
            labelKo: table.labelKo,
            rows: rows[0]?.n ?? 0,
          });
        }
        const pilotRow = (await db.select().from(schema.benchmarkExperiments)
          .where(eq(schema.benchmarkExperiments.runLabel, PILOT_RUN_LABEL))
          .limit(1))[0];
        let missingCells: string[] = [];
        let completedCells = 0;
        let expectedCells = 30;
        if (pilotRow) {
          expectedCells = pilotRow.expectedCells;
          const cells = await db.select({
            problemId: schema.benchmarkRuns.problemId,
            system: schema.benchmarkRuns.system,
          }).from(schema.benchmarkRuns)
            .where(eq(schema.benchmarkRuns.experimentId, pilotRow.id));
          completedCells = cells.length;
          const problemIds = JSON.parse(pilotRow.problemIdsJson) as string[];
          const present = new Set(
            cells.map((c) => `${c.problemId}-${c.system}`),
          );
          missingCells = problemIds.flatMap((problemId) =>
            ["A", "B", "C", "D", "E"]
              .map((system) => `${problemId}-${system}`)
              .filter((cell) => !present.has(cell)));
        }
        const complete = pilotRow !== undefined
          && completedCells >= expectedCells;
        return {
          boundary: {
            serverFiles: [
              "server/src/research-layer/index.ts",
              "server/src/research-layer/institute.ts",
              "server/src/research-layer/intelligence.ts",
              "server/src/research-layer/agent.ts",
              "server/src/research-layer/empirical.ts",
            ],
            clientFiles: [
              "client/src/research-layer/index.tsx",
              "client/src/research-layer/institute.tsx",
              "client/src/research-layer/intelligence.tsx",
              "client/src/research-layer/agent.tsx",
              "client/src/research-layer/empirical.tsx",
            ],
            actionCount: FROZEN_RESEARCH_ACTIONS.length,
            scheduledCallers: 0,
            noteKo:
              "코어는 이 경계 진입점만 가져오고 내부 파일을 직접 참조하지 않습니다. "
              + "연구 액션은 수동 실행 전용이며 예약 작업 호출자가 없습니다. "
              + "기록은 삭제하지 않고 보존합니다.",
          },
          tables,
          totalRows: tables.reduce((sum, t) => sum + t.rows, 0),
          pilot: {
            runLabel: PILOT_RUN_LABEL,
            found: pilotRow !== undefined,
            status: pilotRow?.status ?? null,
            completedCells,
            expectedCells,
            missingCells,
            contributionKo: complete
              ? "완료된 동결 회차의 동일 문제 쌍비교로만 기여도를 해석합니다."
              : "기여도 미측정 — 불완전한 회차에서는 구성 요소 기여도를 산출하지 않습니다.",
          },
        };
      },
    }),
  };
}
