// P2-3 frozen research layer checks (run via `bun run check:research`).
//
// The core build gate (scripts/check.mjs) no longer scans the frozen
// institute/intelligence/agent/empirical code; this script validates
// the layer's own invariants separately, on demand and before any
// change that touches the layer. Typechecking still covers the layer
// through the boundary import in actions.ts/design.tsx, so a compile
// break cannot ship silently even though this script is not in the
// core gate.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath (not URL.pathname) so Windows drive letters and
// percent-encoded characters in the checkout path resolve correctly.
const root = fileURLToPath(new URL("..", import.meta.url));
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures += 1;
};

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const serverFiles = walk(join(root, "server", "src", "research-layer"))
  .filter((p) => p.endsWith(".ts"));
const clientFiles = walk(join(root, "client", "src", "research-layer"))
  .filter((p) => p.endsWith(".tsx"));
const layerSource = [...serverFiles, ...clientFiles]
  .map((p) => readFileSync(p, "utf8")).join("\n");
const indexSource = readFileSync(
  join(root, "server", "src", "research-layer", "index.ts"), "utf8");

// Same hygiene invariants the core gate applies to core code.
check("no api_key/token literals with values in frozen layer",
  !/(api_key|apikey|token)\s*[:=]\s*["'][A-Za-z0-9_-]{16,}["']/.test(layerSource));
check("no blanket query invalidation in frozen layer",
  !/invalidateQueries\(\s*\)/.test(layerSource));
check("recharts stays out of frozen layer",
  !/from\s+["']recharts["']/.test(layerSource));
const rawPriceLines = serverFiles
  .flatMap((p) => readFileSync(p, "utf8").split("\n"))
  .filter((line) =>
    /\.from\(schema\.priceHistory\)/.test(line)
    || /FROM price_history(?!_canonical)/.test(line));
check("frozen price reads use canonical view",
  rawPriceLines.every((line) =>
    line.includes("raw-count")
    || line.includes("raw-source-coverage")
    || /COUNT\(\*\)|MAX\(date\)/.test(line)));

// Manifest stays in step with the layer's published actions and with
// the P1-1 catalog classification.
const definedActions = new Set(serverFiles.flatMap((p) =>
  [...readFileSync(p, "utf8").matchAll(/^\s+([a-z][A-Za-z0-9]*): defineAction/gm)]
    .map((m) => m[1])));
const manifestBlock = indexSource.match(
  /FROZEN_RESEARCH_ACTIONS = \[([\s\S]*?)\] as const/)?.[1] ?? "";
const manifestActions = new Set(
  [...manifestBlock.matchAll(/"([a-z][A-Za-z0-9]*)"/g)].map((m) => m[1]));
check("manifest actions match defineAction sites",
  definedActions.size === manifestActions.size
  && [...definedActions].every((name) => manifestActions.has(name)));
const catalogSource = readFileSync(
  join(root, "server", "src", "action-catalog.ts"), "utf8");
check("every frozen action is catalog-classified",
  [...manifestActions].every((name) =>
    new RegExp(`^  ${name}: (?:research|expensiveResearch|structuredIngest)\\(`, "m")
      .test(catalogSource)));

// Manifest tables exist in the schema; records are preserved — the
// only deletes allowed are the pre-existing snapshot prunes of
// institute_runs / intelligence_audits, never experiment records.
const schemaSource = readFileSync(join(root, "server", "src", "schema.ts"), "utf8");
const tableBlock = indexSource.match(
  /FROZEN_RESEARCH_TABLES = \[([\s\S]*?)\] as const/)?.[1] ?? "";
const manifestTables = [...tableBlock.matchAll(/name: "([a-z_]+)"/g)]
  .map((m) => m[1]);
check("manifest tables exist in schema",
  manifestTables.length === 16
  && manifestTables.every((name) =>
    schemaSource.includes(`sqliteTable("${name}"`)
    || schemaSource.includes(`"${name}",`)));
const deleteTargets = [...layerSource.matchAll(/db\.delete\(schema\.([A-Za-z]+)\)/g)]
  .map((m) => m[1]);
check("frozen records are never deleted (snapshot prune only)",
  deleteTargets.every((name) =>
    name === "instituteRuns" || name === "intelligenceAudits")
  && !/DELETE FROM|DROP TABLE/.test(layerSource));

// Honesty invariants: pilot incompleteness and unmeasured
// contribution stay explicit; no scheduled caller is registered
// from inside the layer.
check("pilot contribution stays unmeasured while incomplete",
  indexSource.includes("기여도 미측정")
  && layerSource.includes("불완전한 회차에서는 기여도를 산출하지 않습니다"));
check("no scheduled caller inside frozen layer",
  !/runScheduled|spawnTask/.test(
    serverFiles.filter((p) => !p.endsWith("empirical.ts"))
      .map((p) => readFileSync(p, "utf8")).join("\n")));

if (failures > 0) {
  console.error(`${failures} frozen-layer check(s) failed`);
  process.exit(1);
}
console.log("All frozen research layer checks passed");
