// Static repository checks (run via `bun run test` after typecheck).
// Guards the invariants the 2026-12-17 full audit found broken:
// Korean html lang/title, zoom allowed, no external font requests,
// no API keys in source, coverage definition documented in code.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath (not URL.pathname) so Windows drive letters and
// percent-encoded characters in the checkout path resolve correctly.
const root = fileURLToPath(new URL("..", import.meta.url));
// Walked paths use the platform separator (backslashes on Windows);
// normalize to a POSIX-style root-relative path before matching on
// directory names, so checks behave identically on every platform.
const relPosix = (p) => relative(root, p).split(sep).join("/");
const isResearchLayer = (p) => relPosix(p).split("/").includes("research-layer");
let failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures += 1;
};

const indexHtml = readFileSync(join(root, "client", "index.html"), "utf8");
check("index.html lang=ko", indexHtml.includes('lang="ko"'));
check("index.html title is Financial Monitor", indexHtml.includes("<title>Financial Monitor</title>"));
check("index.html allows zoom", !indexHtml.includes("user-scalable=no"));

const theme = readFileSync(join(root, "client", "src", "theme.css"), "utf8");
check("theme.css has no external @import url", !/@import\s+url\(/.test(theme));

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const sources = [...walk(join(root, "server", "src")), ...walk(join(root, "client", "src"))]
  .filter((p) => /\.(ts|tsx)$/.test(p));
// P2-3: the frozen research layer is excluded from the core gate's
// source scans; scripts/check-research.mjs validates its invariants
// separately (bun run check:research). Catalog completeness below
// still walks every server file so no action escapes classification.
const coreSources = sources.filter((p) => !isResearchLayer(p));
const allSource = coreSources.map((p) => readFileSync(p, "utf8")).join("\n");
check("no api_key/token literals with values in source",
  !/(api_key|apikey|token)\s*[:=]\s*["'][A-Za-z0-9_-]{16,}["']/.test(allSource));
check("coverage definition excludes missing rows",
  allSource.includes("결측 행 제외"));
check("dashboard quotes query is symbol-bounded",
  allSource.includes("main loading bottleneck"));
check("lead story excludes UNVERIFIED/CONFLICT",
  allSource.includes("never become the lead story"));
// P0-2: mutations invalidate named query-key scopes only; a blanket
// invalidation refetches every mounted query (incl. the dashboard).
check("no blanket query invalidation",
  !/invalidateQueries\(\s*\)/.test(allSource));
// P0-4: price value reads go through the canonical source-priority
// view. The raw table is touched only by writes, the gap-fill
// source-coverage guard, stored-row counts, and the data-version
// fingerprint; those sites carry a raw-count/raw-source-coverage
// marker or are pure COUNT/MAX aggregates.
const rawPriceLines = coreSources
  .filter((p) => !p.endsWith("data-version.ts") && !p.endsWith("schema.ts"))
  .flatMap((p) => readFileSync(p, "utf8").split("\n"))
  .filter((line) =>
    /\.from\(schema\.priceHistory\)/.test(line)
    || /FROM price_history(?!_canonical)/.test(line));
check("price reads use canonical view",
  rawPriceLines.every((line) =>
    line.includes("raw-count")
    || line.includes("raw-source-coverage")
    || /COUNT\(\*\)|MAX\(date\)/.test(line)));
check("price upserts key on source",
  !/target: \[schema\.priceHistory\.symbol, schema\.priceHistory\.date\]/.test(allSource));
// P1-1: every published action is classified exactly once in
// action-catalog.ts; a new defineAction without a catalog entry (or
// a stale entry) fails the build instead of silently joining the
// flat read/write/collect/ingest/research surface.
const serverSources = walk(join(root, "server", "src")).filter((p) => p.endsWith(".ts"));
const actionNames = new Set(serverSources.flatMap((p) =>
  [...readFileSync(p, "utf8").matchAll(/^\s+([a-z][A-Za-z0-9]*): defineAction/gm)]
    .map((m) => m[1])));
const catalogSource = readFileSync(join(root, "server", "src", "action-catalog.ts"), "utf8");
const catalogNames = new Set([...catalogSource.matchAll(
  /^  ([a-z][A-Za-z0-9]*): (?:read|write|collect|expensiveCollect|base64Ingest|structuredIngest|destructive|research|expensiveResearch)\(/gm)]
  .map((m) => m[1]));
check("every action is classified in action-catalog",
  [...actionNames].every((name) => catalogNames.has(name))
  && [...catalogNames].every((name) => actionNames.has(name)));
// P1-1: destructive deletes stay confirm-gated, and every base64
// ingest channel accepts checksum + idempotency key.
check("destructive deletes require confirm",
  (allSource.match(/confirm: z\.boolean\(\)\.default\(false\)/g) ?? []).length >= 3);
// P1-2: the FK/CHECK registry (integrity.ts) and migration 0029 stay
// in step: every FK clause and at least the enum/range CHECKs are in
// the migration, and the schema declares the same references.
const migration29 = readFileSync(
  join(root, "drizzle", "0029_p1_2_fk_check_constraints.sql"), "utf8");
check("P1-2 migration carries FK and CHECK constraints",
  (migration29.match(/FOREIGN KEY/g) ?? []).length >= 14
  && (migration29.match(/CHECK \(/g) ?? []).length >= 55
  && migration29.includes("concept_dict_identity_idx"));
check("schema declares FK references",
  (allSource.match(/\.references\(/g) ?? []).length >= 14);
check("base64 ingest accepts checksum and idempotency key",
  (allSource.match(/payloadSha256: payloadSha256Schema/g) ?? []).length >= 6
  && (allSource.match(/withIngestGuard\(ctx, "/g) ?? []).length >= 6);

// P1-3: full-return actions stay paginated and heavy recalculations
// stay snapshot-cached. Screener/coverage accept limit/offset and
// report totalFiltered; the snapshot table and fingerprint cache
// exist; clients must not go back to downloading the whole coverage
// list (bare getFinancialCoverage({}) / getScreener({}) calls).
const migration30 = readFileSync(
  join(root, "drizzle", "0030_p1_3_analysis_snapshot_cache.sql"), "utf8");
check("P1-3 snapshot cache table migration",
  migration30.includes("CREATE TABLE analysis_snapshots"));
check("P1-3 screener and coverage are paginated",
  (allSource.match(/totalFiltered: z\.number\(\)/g) ?? []).length >= 3
  && allSource.includes("loadFinancialCoveragePage")
  && allSource.includes("getOrComputeSnapshot"));
check("P1-3 clients do not fetch full lists",
  !/getFinancialCoverage\(\{\}\)/.test(allSource)
  && !/getScreener\(\{\}\)/.test(allSource));

// P1-4: hash routing + server-canonical state. The shell must listen
// for hashchange (back/forward), read/write canonical state through
// the shell-state actions, and whole-replace user-data saves must
// carry baseVersion so a stale tab cannot clobber a newer save.
// localStorage fm-workspace writes stay inside the cache helper.
check("P1-4 hash routing wired",
  allSource.includes('"hashchange"')
  && allSource.includes("parseHash")
  && allSource.includes("formatHash"));
check("P1-4 server-canonical shell state",
  allSource.includes("getShellState")
  && allSource.includes("saveShellState")
  && allSource.includes("shell_state_v1"));
check("P1-4 versioned whole-replace saves",
  (allSource.match(/baseVersion/g) ?? []).length >= 8
  && allSource.includes("다른 화면에서 먼저 저장됐습니다"));
check("P1-4 fm-workspace cache writes are centralized",
  (allSource.match(/localStorage\.setItem\("fm-workspace"/g) ?? []).length === 1);
// Restore-before-paint (2026-12-25): the main screen painted, then
// swapped to the restored screen seconds later with no click,
// because getShellState only started after the shell mounted and
// adoption ignored scrolling/reading. The canonical read must be
// prefetched in parallel with the dashboard, adoption must happen
// only before first paint (initial state or behind the restore
// gate), a late canonical route must defer instead of swapping a
// painted screen, and shell saves must be serialized so they
// cannot land out of order.
check("shell restore decided before first paint",
  /prefetchQuery\(\{\s*queryKey: \["shellState"\]/.test(allSource)
  && allSource.includes("prefetchedShellState")
  && allSource.includes("restoreGateOpen")
  && allSource.includes("canonicalDeferredRef")
  && allSource.includes("interactedRef")
  && allSource.includes("enqueueSave"));

// P2-1: giant-file split + catalog data modules. Series/instrument/
// calendar/13F-manager catalogs live as data under server/src/catalog/
// (adding an entry is a data edit there); providers/freedata must not
// re-inline definitions, and catalog keys stay unique.
const catalogSeries = readFileSync(join(root, "server", "src", "catalog", "series.ts"), "utf8");
const catalogInstruments = readFileSync(join(root, "server", "src", "catalog", "instruments.ts"), "utf8");
const catalogCalendar = readFileSync(join(root, "server", "src", "catalog", "calendar.ts"), "utf8");
const catalogManagers = readFileSync(join(root, "server", "src", "catalog", "managers13f.ts"), "utf8");
const providersSrc = readFileSync(join(root, "server", "src", "providers.ts"), "utf8");
const freedataSrc = readFileSync(join(root, "server", "src", "freedata.ts"), "utf8");
check("P2-1 catalogs are data modules",
  catalogSeries.includes("export const SERIES_CATALOG")
  && catalogInstruments.includes("export const INSTRUMENTS")
  && catalogCalendar.includes("export const RELEASE_CALENDAR")
  && catalogManagers.includes("export const MANAGERS_13F")
  && !/export const SERIES_CATALOG/.test(providersSrc)
  && !/export const INSTRUMENTS/.test(providersSrc)
  && !/const MANAGERS_13F/.test(freedataSrc));
const cikList = [...catalogManagers.matchAll(/cik: "(\d+)"/g)].map((m) => m[1]);
check("P2-1 13F manager CIKs unique",
  cikList.length >= 24 && new Set(cikList).size === cikList.length);
const instrumentKeys = [...catalogInstruments.matchAll(/\{ key: "([A-Z.]+)"/g)].map((m) => m[1]);
check("P2-1 instrument keys unique",
  instrumentKeys.length >= 10 && new Set(instrumentKeys).size === instrumentKeys.length);
check("P2-1 design screens split",
  allSource.includes("design-markets") && allSource.includes("design-indicators")
  && allSource.includes("design-shared") && allSource.includes("dashboard-data")
  && allSource.includes("market-calendar"));

// Regression bundle (2026-12-24): the P0-1 fixes regressed silently —
// recharts came back, formula-check was not a package script, and the
// server build bypassed the gate. These checks make each regression
// fail the build instead of relying on a completion report.
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const bunLock = readFileSync(join(root, "bun.lock"), "utf8");
check("recharts stays removed (dead dependency)",
  !("recharts" in (packageJson.dependencies ?? {}))
  && !/"recharts":/.test(bunLock)
  && !/from\s+["']recharts["']/.test(allSource));
check("formula/routing checks are package scripts",
  packageJson.scripts?.["formula-check"] === "bun scripts/formula-check.ts"
  && packageJson.scripts?.["routing-check"] === "bun scripts/routing-check.ts"
  && packageJson.scripts?.check === "bun scripts/check.mjs");
check("every build entry point runs the gate",
  (packageJson.scripts?.build ?? "").startsWith("bun run build:gate")
  && (packageJson.scripts?.["build:server"] ?? "").startsWith("bun run build:gate")
  && readFileSync(join(root, "client", "build.mjs"), "utf8")
    .includes("scripts/formula-check.ts"));
check("snapshot persistence is reported, not swallowed",
  allSource.includes("persisted: snap.persisted")
  && allSource.includes("warmAnalysisSnapshots")
  && allSource.includes("loadPersistenceStatus"));
check("artifact retention prune script wired",
  packageJson.scripts?.prune === "bun scripts/prune-artifacts.mjs");
// 2026-12-24 lightening (weight measurement: home 2.2-3.3s server
// assembly, calendar ~2.1s, single 1.1MB bundle): dashboard payload
// snapshot-cached under its version token with segment timing
// returned, indicator summaries via per-series indexed LIMIT 54
// (not a window over all observations), quote bars date-bounded,
// and every poll pinned to stop while the page is hidden.
check("dashboard snapshot + segment timing wired",
  allSource.includes("DASHBOARD_SNAPSHOT_KEY")
  && allSource.includes("loadDashboardPayload")
  && allSource.includes("dashboardTimingSchema")
  && allSource.includes("fromSnapshot: snap.fromCache"));
check("indicator summaries use per-series indexed limit",
  readFileSync(join(root, "server", "src", "dashboard-data.ts"), "utf8")
    .includes("ORDER BY period_date DESC LIMIT ${obsLimit}"));
check("polls stop while page hidden",
  // dashboard + alerts + operations in core source; the frozen
  // research layer's empirical poll carries the same pin but is
  // outside this gate's source scan.
  (allSource.match(/refetchIntervalInBackground: false/g) ?? []).length >= 3);
// P2-1 residual: actions.ts/providers.ts (and the other giant files)
// were NOT split in P2-1 — only design.tsx and the catalogs were.
// Budgets freeze current sizes so they cannot grow further before
// their own split stages; lowering a budget is the split's job.
const LINE_BUDGETS = {
  "server/src/actions.ts": 5060,
  "server/src/providers.ts": 3450,
  "server/src/research-layer/agent.ts": 4600,
  "server/src/research-layer/institute.ts": 1850,
  "server/src/research-layer/intelligence.ts": 1550,
  "server/src/research-layer/empirical.ts": 1950,
  "server/src/history.ts": 4050,
  "server/src/research.ts": 3150,
  "client/src/design.tsx": 2345,
};
for (const [file, budget] of Object.entries(LINE_BUDGETS)) {
  // LINE_BUDGETS keys stay POSIX-style for display; split before
  // joining so the actual file access is platform-independent.
  const lines = readFileSync(join(root, ...file.split("/")), "utf8").split("\n").length;
  check(`giant-file budget ${file} (${lines}/${budget})`, lines <= budget);
}

// P2-2b: security master. Migration 0031 creates securities /
// security_tickers / security_links and stamps only universe +
// holdings; the large tables stay join-resolved (design §9-1), the
// name match stays a candidate (never fills cusip or holdings
// security_id), and list refreshes keep syncing new symbols.
const migration31 = readFileSync(
  join(root, "drizzle", "0031_p2_2b_security_master.sql"), "utf8");
check("P2-2b security master migration",
  migration31.includes("CREATE TABLE securities")
  && migration31.includes("CREATE TABLE security_tickers")
  && migration31.includes("CREATE TABLE security_links")
  && migration31.includes("ALTER TABLE universe_members ADD COLUMN security_id")
  && migration31.includes("ALTER TABLE institutional_holdings ADD COLUMN security_id")
  && !/ALTER TABLE (price_history|company_financials)/.test(migration31));
check("P2-2b sync wired into list refresh and catalog",
  allSource.includes("syncSecurityMaster")
  && allSource.includes("getSecurityMaster")
  && (allSource.match(/await syncSecurityMaster\(ctx\)/g) ?? []).length >= 2);
check("P2-2b name match stays candidate",
  allSource.includes('method: "name_match"')
  && allSource.includes('confidence: "candidate"')
  && !/cusip:\s*row\.cusip/.test(allSource));

// P2-2c: grade/universe history recording. Migration 0032 creates
// grade_history/universe_history; recording is diff-based and wired
// into list refresh and grade recomputation; the baseline is never
// backdated (earlier intervals stay "시점 정보 없음").
const migration32 = readFileSync(
  join(root, "drizzle", "0032_p2_2c_grade_universe_history.sql"), "utf8");
check("P2-2c history migration",
  migration32.includes("CREATE TABLE grade_history")
  && migration32.includes("CREATE TABLE universe_history")
  && migration32.includes("grade_history_current_idx")
  && !/ALTER TABLE (price_history|company_financials|universe_members)/.test(migration32));
check("P2-2c recording wired into refresh and recompute",
  allSource.includes("recordGradeUniverseHistory")
  && allSource.includes("getGradeUniverseHistory")
  && (allSource.match(/recordGradeUniverseHistory\(ctx/g) ?? []).length >= 3);
check("P2-2c baseline honesty (no backfill)",
  allSource.includes("시점 정보 없음")
  && allSource.includes('source: isBaseline ? "baseline"')
  && !/validFrom: member\./.test(allSource));

// P2-2d: point-in-time read path (design §5.2·§5.3·§6). Migration
// 0033 links consensus snapshots to the security master only; the
// large tables stay join-resolved. The as-of query must keep its
// knowledge-time filters (filed <= basis date, snapshot as_of <=
// cutoff, grade interval covering the cutoff), count exclusions
// instead of filling them, and read prices through the canonical
// view. Dropping any of these reopens lookahead silently.
const migration33 = readFileSync(
  join(root, "drizzle", "0033_p2_2d_consensus_security_link.sql"), "utf8");
check("P2-2d consensus security link migration",
  migration33.includes("ALTER TABLE consensus_snapshots ADD COLUMN security_id")
  && migration33.includes("consensus_snapshots_symbol_as_of_idx")
  && !/ALTER TABLE (price_history|company_financials)/.test(migration33));
const pointInTimeSrc = readFileSync(
  join(root, "server", "src", "point-in-time.ts"), "utf8");
check("P2-2d as-of contract filters stay in place",
  pointInTimeSrc.includes("getPointInTime")
  && pointInTimeSrc.includes("fact.filed <= asOfDate")
  && pointInTimeSrc.includes("row.asOf.getTime() <= cutoffMs")
  && pointInTimeSrc.includes("row.validFrom.getTime() <= cutoffMs")
  && pointInTimeSrc.includes("factsExcludedNoFiledDate")
  && pointInTimeSrc.includes("restatedAfterAsOf")
  && pointInTimeSrc.includes("price_history_canonical")
  && pointInTimeSrc.includes("시점 정보 없음"));
check("P2-2d consensus sync stamps security_id",
  allSource.includes("securityIdBySymbol")
  && allSource.includes("getPointInTime: read("));

// P2-2e: 13F CUSIP confirmation from SEC FTD evidence. Migration
// 0034 adds the observation table only; confirmation requires the
// mutual-latest 1:1 rule with placeholder symbols excluded, stamps
// holdings from confirmed identities only, never overwrites the
// name-matched symbol, and accumulates through the daily free-data
// source as well as the explicit collect action.
const migration34 = readFileSync(
  join(root, "drizzle", "0034_p2_2e_cusip_ftd_observations.sql"), "utf8");
check("P2-2e CUSIP observation migration",
  migration34.includes("CREATE TABLE cusip_symbol_observations")
  && migration34.includes("institutional_holdings_cusip_idx")
  && !/ALTER TABLE (price_history|company_financials)/.test(migration34)
  && !/DROP|DELETE FROM/.test(migration34));
const cusipSrc = readFileSync(join(root, "server", "src", "cusip-links.ts"), "utf8");
check("P2-2e confirmation rule stays mutual-latest 1:1",
  cusipSrc.includes("classifyObservations")
  && cusipSrc.includes("PLACEHOLDER_SYMBOL")
  && cusipSrc.includes('method: "cusip_exact"')
  && cusipSrc.includes('confidence: "confirmed"')
  && cusipSrc.includes("fails-deliver-data/cnsfails")
  && !/UPDATE institutional_holdings\s+SET symbol/.test(allSource)
  && !/symbol:\s*target\.ticker/.test(cusipSrc));
check("P2-2e collection wired into free-data and catalog",
  allSource.includes('"cusip-ftd"')
  && allSource.includes("collectCusipLinks: expensiveCollect(")
  && allSource.includes("confirmedCusipSecurity"));

// P2-3: frozen research layer isolation. Core code reaches the layer
// only through its boundary entry (server/src/research-layer/index.ts
// composed in actions.ts, client/src/research-layer/index.tsx lazily
// loaded in design.tsx); internal files are never imported from core,
// and the layer never imports core composition modules back. The
// layer's own invariants live in scripts/check-research.mjs so the
// core gate does not scan frozen code.
const coreImportLines = coreSources.flatMap((p) =>
  readFileSync(p, "utf8").split("\n")
    .filter((line) => /from\s+["']\./.test(line) || /import\(["']\./.test(line))
    .map((line) => ({ path: p, line })));
check("P2-3 core never imports frozen internals",
  coreImportLines.every(({ line }) =>
    !/research-layer\/(institute|intelligence|agent|empirical)/.test(line)
    && !/from\s+["']\.\/(institute|intelligence|agent|empirical)["']/.test(line)
    && !/import\(["']\.\/(institute|intelligence|agent|empirical)["']\)/.test(line)));
const boundaryImporters = coreImportLines
  .filter(({ line }) => /research-layer["']/.test(line))
  .map(({ path }) => relPosix(path).split("/").slice(-2).join("/"));
check("P2-3 boundary entry imported only by composition roots",
  boundaryImporters.length === 2
  && boundaryImporters.includes("src/actions.ts")
  && boundaryImporters.includes("src/design.tsx"));
const frozenSources = sources.filter((p) => isResearchLayer(p));
const frozenSource = frozenSources
  .map((p) => readFileSync(p, "utf8")).join("\n");
check("P2-3 frozen layer does not import core composition",
  !/from\s+["']\.\.\/(actions|design|operations|terminal|roadmap)["']/.test(frozenSource));
check("P2-3 manifest and status action wired",
  frozenSource.includes("FROZEN_RESEARCH_TABLES")
  && frozenSource.includes("FROZEN_RESEARCH_ACTIONS")
  && frozenSource.includes("getFrozenResearchStatus")
  && frozenSource.includes("기여도 미측정")
  && allSource.includes("getFrozenResearchStatus: research(")
  && packageJson.scripts?.["check:research"] === "bun scripts/check-research.mjs");

// P2-4: observability & recovery. Migration 0035 adds only the
// telemetry/error/drill log tables; retention prunes log tables
// only (never data or frozen research rows); client latency timing
// wraps every api call with the report actions excluded; client
// errors are reported from the boundary and window handlers.
const migration35 = readFileSync(
  join(root, "drizzle", "0035_p2_4_observability_recovery.sql"), "utf8");
check("P2-4 observability migration",
  migration35.includes("CREATE TABLE action_telemetry")
  && migration35.includes("CREATE TABLE client_error_reports")
  && migration35.includes("CREATE TABLE restore_drills")
  && !/ALTER TABLE|DROP/.test(migration35));
const observabilitySrc = readFileSync(
  join(root, "server", "src", "observability.ts"), "utf8");
check("P2-4 retention prunes log tables only",
  observabilitySrc.includes("RETENTION_POLICY")
  && observabilitySrc.includes("pruneObservabilityLogs")
  && !/DELETE FROM (price_history|company_financials|universe_members|institutional_holdings|benchmark_|research_|institute_|empirical_)/.test(observabilitySrc)
  && observabilitySrc.includes("status != 'running'"));
check("P2-4 telemetry and error reporting wired",
  allSource.includes("reportActionTelemetry")
  && allSource.includes("reportClientError")
  && allSource.includes("TELEMETRY_EXCLUDED")
  && allSource.includes("installClientErrorReporting")
  && allSource.includes("getObservability: read(")
  && allSource.includes("recordRestoreDrill: write("));

// Operations verification bundle: actual-store verification record,
// Nasdaq backoff/banner freshness alignment, telemetry flush on
// hide, weekly success at snapshot time, freedata gate single
// source, consensus sync riding the earnings ingest.
const migration36 = readFileSync(
  join(root, "drizzle", "0036_ops_verification_runs.sql"), "utf8");
check("ops verification migration",
  migration36.includes("CREATE TABLE ops_verification_runs")
  && migration36.includes("action_telemetry ADD COLUMN source"));
check("ops verification wired with criteria",
  allSource.includes("runOperationsVerification: expensiveCollect(")
  && allSource.includes("getOperationsVerification: read(")
  && allSource.includes("AUDIT_CRITERIA_KO")
  && allSource.includes("ops_verification_runs"));
check("nasdaq backoff and banner freshness aligned",
  allSource.includes("nasdaqBackoff")
  && allSource.includes("저장본 신선 (대체 출처 보완 가능)"));
check("telemetry flushes on page hide",
  allSource.includes('"pagehide"')
  && allSource.includes("visibilitychange"));
// 2026-12-24 fixable-items follow-up: price comparison decomposed
// by cause, calendar window filtered in SQL, mobile minimum text.
check("price comparison decomposed by cause",
  allSource.includes("loadPriceSourceComparison")
  && allSource.includes("over1RecentUnexplained")
  && allSource.includes("cleanMeanAbsPct")
  && allSource.includes("원인 분해"));
check("calendar window filtered in SQL",
  allSource.includes("gte(schema.calendarEvents.eventDate, from)")
  && allSource.includes("loadIndicatorSummaries(ctx, relatedIds, 2)"));
check("mobile minimum text size and contrast tokens",
  theme.includes("--positive: #2c6e5e")
  && theme.includes("--negative: #a44a46")
  && theme.includes("max-width: 639px"));
// Chart expression stage 2 (2026-12-25): frontier and payoff charts
// render through the shared measured-width XyPlot frame (nice ticks,
// gridlines, axis units, crosshair readout) instead of a fixed
// 640-wide viewBox whose type shrank on phones.
check("frontier/payoff charts use shared XY frame",
  allSource.includes("export function XyPlot")
  && (allSource.match(/<XyPlot/g) ?? []).length >= 2
  && allSource.includes("자본배분선 (무위험수익률에서 최대 샤프 지점을 지나는 직선)")
  && allSource.includes("이익 구간")
  && !/viewBox=\{`0 0 \$\{W\} \$\{H\}`\}/.test(allSource));
// Chart expression stage 3 (2026-12-25): macro/comparison polish —
// NBER recession shading from stored USREC, dual-axis colour/unit
// matching with an explicit caution, reference levels inside the
// domain, direct end labels, common-base rebasing, fixed heatmap
// scale, yield-curve spread readouts.
check("macro/comparison chart polish (stage 3)",
  allSource.includes("bandsFromMonthlyFlag")
  && allSource.includes("useRecessionBands")
  && allSource.includes('"fred:USREC"')
  && allSource.includes("NBER 경기침체 구간")
  && allSource.includes("이중축 차트입니다")
  && allSource.includes("referenceLines")
  && allSource.includes("endLabels")
  && allSource.includes("공통 시작일")
  && allSource.includes("HEATMAP_SCALE_PCT = 3")
  && allSource.includes("10년−2년")
  && theme.includes("--chart-band"));
check("weekly success recorded at snapshot time",
  allSource.includes("주간 스냅샷 생성 완료 · 서술 분석 작업 시작 (서술 대기)"));
check("freedata gate single source (no settings mirror)",
  freedataSrc.includes("lives only in operation_job_state")
  && !freedataSrc.includes("read as a fallback"));
check("consensus sync rides earnings ingest",
  (allSource.match(/syncConsensusSnapshots\.handler/g) ?? []).length >= 2);

// Stage 1 completeness/deepening: matrix published, telemetry
// sample floor (insufficient, not pass), restore-drill auto
// re-verification, canonical last-success shared by screen/alerts/
// verification, coverage-audit key classification.
const migration37 = readFileSync(
  join(root, "drizzle", "0037_ops_verification_restore_drill_trigger.sql"), "utf8");
check("stage1 completeness matrix wired",
  allSource.includes("getCompletenessMatrix: read(")
  && allSource.includes("완결성 매트릭스 (도메인 × 등급)")
  && allSource.includes("price-source-agreement"));
check("stage1 telemetry sample floor",
  allSource.includes("telemetryClient >= 20")
  && allSource.includes('"insufficient"')
  && allSource.includes("표본 부족"));
check("stage1 restore drill auto re-verifies",
  migration37.includes("'restore-drill'")
  && allSource.includes('appendVerificationRun(ctx, "restore-drill", false)')
  && allSource.includes("staleReasonKo"));
check("stage1 canonical last success shared",
  (allSource.match(/canonicalLastSuccess\(/g) ?? []).length >= 4);
check("stage1 coverage audit keys classified",
  allSource.includes("coverage-audit-keys")
  && allSource.includes("series_pk LIKE 'price:%'"));

// Stage 2 price completion: core/extended adjusted-price rotation
// wired into the 30-minute combined collect and the weekly
// bootstrap, grade scopes on collectAdjustedPrices, attempt memory
// so failing tickers cannot block the rotation head.
check("stage2 price completion rotation wired",
  allSource.includes("collectPriceCompletionChunk")
  && allSource.includes('"core-extended"')
  && allSource.includes("price_completion_attempts")
  && allSource.includes("remainingIncomplete"));
check("stage2 completion rides combined collect and bootstrap",
  (allSource.match(/collectPriceCompletionChunk\(\s*ctx/g) ?? []).length >= 2
  && allSource.includes('"price-completion"'));

// Stage 3 forecast/linkage deepening: consensus core rotation inside
// the Finnhub free cap with requested/seen state, insider core
// rotation with checked state, 13F previous-quarter backfill with
// confirmed-vs-name-match display, House PTR PDF text-layer parsing
// with no_text honesty, and news-tag precision (generic tickers,
// source titles/claims, rejected reviews preserved).
const migration38 = readFileSync(
  join(root, "drizzle", "0038_stage3_linkage_deepening.sql"), "utf8");
check("stage3 linkage migration",
  migration38.includes("CREATE TABLE insider_collection_state")
  && migration38.includes("CREATE TABLE consensus_collection_state")
  && migration38.includes("CREATE TABLE congress_ptr_transactions")
  && migration38.includes("CREATE TABLE congress_ptr_parse_state")
  && migration38.includes("CREATE TABLE news_ticker_tag_reviews")
  && !/ALTER TABLE (price_history|company_financials)/.test(migration38));
check("stage3 consensus rotation wired",
  allSource.includes("selectConsensusRotation")
  && allSource.includes("recordConsensusRequested")
  && allSource.includes("recordConsensusSeen")
  && allSource.includes("earnings: parsed.data.earnings"));
check("stage3 insider rotation wired",
  allSource.includes("insider_collection_state")
  && allSource.includes("핵심급 21일 내 확인")
  && !allSource.includes("관심+상위 12종목"));
check("stage3 13F history and link distinction wired",
  allSource.includes("직전 분기 소급")
  && allSource.includes('linkType: "confirmed"')
  && allSource.includes("확정 연결")
  && allSource.includes("이름 매칭"));
check("stage3 PTR parsing wired with no_text honesty",
  allSource.includes("parsePtrTransactions")
  && allSource.includes("extractPdfText")
  && allSource.includes('"no_text"')
  && allSource.includes("congress_ptr_parse_state")
  && !allSource.includes("기계 판독하지 않으며"));
check("stage3 news tag precision wired",
  allSource.includes("GENERIC_TICKER_WORDS")
  && allSource.includes("newsTickerTagReviews")
  && allSource.includes("reviewQueue")
  && allSource.includes("extraTextByEvent"));
check("stage3 verification and matrix wired",
  allSource.includes("stage3-linkage")
  && allSource.includes('key: "congress-ptr"'));

// Stage 4 history accumulation: shares intervals, market-cap dated
// observations with derivation method, S&P 500 membership intervals
// and GICS/Nasdaq classification intervals, diff-recorded from list
// refresh and shares collect, baseline never backdated, point-in-time
// read returns the new history with no_info before recording.
const migration39 = readFileSync(
  join(root, "drizzle", "0039_stage4_attribute_history_accumulation.sql"), "utf8");
check("stage4 attribute history migration",
  migration39.includes("CREATE TABLE shares_history")
  && migration39.includes("CREATE TABLE market_cap_history")
  && migration39.includes("CREATE TABLE index_membership_history")
  && migration39.includes("CREATE TABLE classification_history")
  && migration39.includes("market_cap_history_security_date_idx")
  && !/ALTER TABLE (price_history|company_financials|universe_members)/.test(migration39)
  && !/DROP|DELETE FROM/.test(migration39));
check("stage4 recording wired into refresh and shares collect",
  allSource.includes("recordAttributeHistory")
  && allSource.includes("getAttributeHistory: read(")
  && allSource.includes("recordAttributeHistory: write(")
  && (allSource.match(/recordAttributeHistory\(ctx/g) ?? []).length >= 4);
check("stage4 baseline honesty and derivation method kept",
  allSource.includes("기록 시작 시점 구성원 (편입 시점 아님")
  && allSource.includes('marketCapSource: c.marketCapSource')
  && allSource.includes("cap is never overwritten")
  && pointInTimeSrc.includes("capitalization")
  && pointInTimeSrc.includes("indexMembership")
  && pointInTimeSrc.includes("classification")
  && pointInTimeSrc.includes("시점 정보 없음"));
check("stage4 verification wired",
  allSource.includes("stage4-history")
  && allSource.includes("주식수·시가총액·지수·분류 이력 (4단계)"));

// Stage 5 empty loops: status is derived from stored records and
// published with reason + activation condition; local surfaces state
// inactive/waiting explicitly, and no seed path fabricates holdings,
// forecasts, chains or futures prices to close a loop.
check("stage5 empty-loop status wired",
  allSource.includes("getEmptyLoopStatus: read(")
  && allSource.includes("빈 루프 상태 (5단계)")
  && allSource.includes("stage5-empty-loops")
  && allSource.includes("loadEmptyLoopStatus"));
check("stage5 inactive reasons on local surfaces",
  allSource.includes("포트폴리오 평가 루프 미가동 · 실보유 미입력")
  && allSource.includes("옵션 체인 수집은 비활성입니다")
  && allSource.includes("선물 내재 정책경로 비활성")
  && allSource.includes("차트 주석은 사용 가능하지만 아직 미사용입니다"));
check("forecast loop wired (records, scoring, review)",
  allSource.includes("forecast_records")
  && allSource.includes("runForecastLoop")
  && allSource.includes("addManualForecast")
  && allSource.includes("reviewForecast")
  && allSource.includes("naiveProbabilityUp")
  && existsSync(join(root, "drizzle", "0041_forecast_record_evaluation_loop.sql")));
check("stage5 does not seed empty loops",
  !/INSERT INTO (portfolio_transactions|research_forecasts|chart_annotations|option_chain_snapshots)/i
    .test(allSource)
  && allSource.includes("예시 보유는 만들지 않습니다")
  && allSource.includes("사후 전망은 만들지 않습니다"));

// P1 stabilization (2026-12-25): idempotency keys are claimed
// atomically before the body runs, ingest callbacks carry runId and
// verify ownership before writing, multi-result runs record parts
// of their own run only, and no callback finishes "the latest" run.
const migration40 = readFileSync(
  join(root, "drizzle", "0040_p1_stabilization_idempotency_run_parts.sql"), "utf8");
check("P1 stabilization migration",
  migration40.includes("operation_run_parts")
  && migration40.includes("owner_token")
  && migration40.includes("lease_expires_at")
  && !/DROP TABLE `operation_runs`|DELETE FROM/.test(migration40));
check("P1 idempotency claim before body",
  allSource.includes("claimIdempotencyKey")
  && allSource.includes("onConflictDoUpdate")
  && allSource.includes("IDEMPOTENCY_CLAIM_TTL_MS")
  && !allSource.includes("finishLatestOperationRun"));
check("P1 run ownership verified before ingest writes",
  allSource.includes("verifyRunCallback")
  && allSource.includes("staleCallbackReason")
  && allSource.includes("recordRunPart")
  && allSource.includes("runId=${runId}")
  && (allSource.match(/runId: runIdSchema/g) ?? []).length >= 8);
check("P1 stability test wired into gate",
  packageJson.scripts?.["p1-stability-check"] === "bun scripts/p1-stability-check.ts"
  && (packageJson.scripts?.["build:gate"] ?? "").includes("p1-stability-check"));

// Windows checkout gate (2026-12-25): a plain GitHub checkout has no
// Muse-only @hatch/space-sdk (/opt/hatch path in package.json), so
// the gate's formula/routing checks must import only SDK-free real
// modules, and stale pre-research-layer root duplicates (which the
// snapshot push could not delete) must not reappear in the tree.
check("no stale root research duplicates",
  ["agent", "empirical", "institute", "intelligence", "optimization"]
    .every((name) =>
      !existsSync(join(root, "server", "src", `${name}.ts`))
      && !existsSync(join(root, "client", "src", `${name}.tsx`))));
const formulaCheckSrc = readFileSync(
  join(root, "scripts", "formula-check.ts"), "utf8");
const sdkFreeGateModules = [
  "server/src/contribution.ts", "server/src/optimizer.ts",
  "server/src/finance-math.ts", "server/src/practitioner-math.ts",
  "server/src/plausibility.ts", "server/src/idempotency.ts",
  "client/src/routing.ts",
];
check("gate formula modules are SDK-free",
  !formulaCheckSrc.includes('from "../server/src/practitioner"')
  && sdkFreeGateModules.every((rel) =>
    !/from "@hatch\/space-sdk"/.test(
      readFileSync(join(root, ...rel.split("/")), "utf8")
        .replace(/import type[^;]*;/g, ""))));


// Separation plan stages 0-5 (2026-12-25): baseline documented,
// read actions pure (no DB write / spawn / external fetch /
// materialization in a read-classified handler), snapshot read
// models materialized by the collection pipeline with SWR reads,
// dashboard lite/full split + operations version-token poll,
// per-source circuit breaker, and SLO observability. These checks
// keep each stage from silently regressing.
check("stage0 baseline documented",
  existsSync(join(root, "docs", "snapshot-read-separation-baseline.md")));
const readActionNames = new Set([...catalogSource.matchAll(
  /^  ([a-z][A-Za-z0-9]*): read\(/gm)].map((m) => m[1]));
const READ_FORBIDDEN = /\.insert\(|\.update\(|\.delete\(|spawnTask|\bfetch\(|materializeSnapshot|withSnapshotMaterialization|warmReadModels|warmAllSnapshots|computeCoverageAudit|reapStaleBackfillJobs|ensurePilotStarted|invalidate\(|ensureJobState|writeSetting|recordProviderOutcome|markProviderAttempt|runProvider\(/;
const readViolations = [];
for (const path of coreSources.filter((p) => p.includes(`${sep}server${sep}`))) {
  const source = readFileSync(path, "utf8");
  for (const match of source.matchAll(/^\s+([a-z][A-Za-z0-9]*): defineAction\(\{/gm)) {
    if (!readActionNames.has(match[1])) continue;
    const start = match.index + match[0].length;
    const rest = source.slice(start);
    const next = rest.search(/^\s+[a-z][A-Za-z0-9]*: defineAction\(\{/m);
    const block = next === -1 ? rest : rest.slice(0, next);
    if (READ_FORBIDDEN.test(block)) readViolations.push(match[1]);
  }
}
check(`stage1 read actions are pure (${readActionNames.size} read, violations: ${readViolations.join(",") || "none"})`,
  readViolations.length === 0);
check("stage1 coverage recompute split into write action",
  allSource.includes("refreshCoverageAudit: write(")
  && allSource.includes("api.refreshCoverageAudit"));
check("stage2 snapshot models materialized with SWR reads",
  ["news-default:v1", "indicators:v1", "policy:v1", "bills:v1",
    "calendar-home:v1", "calendar:v1", "operations-summary:v1",
    "stale-while-revalidate", "warmReadModels", "warmAllSnapshots",
    "snapshotMetaSchema", "freshnessKo"]
    .every((needle) => allSource.includes(needle)));
check("stage2 warming rides ingest and ops gate",
  allSource.includes("WARM_SCOPE_BY_JOB")
  && (allSource.match(/warmAllSnapshots\(ctx\)/g) ?? []).length >= 2);
check("stage3 dashboard lite/full split and deferred polls",
  allSource.includes("fetchDashboardLite")
  && allSource.includes('detail: "lite"')
  && allSource.includes("fetchOperations")
  && allSource.includes("operationsDataVersion"));
check("stage4 circuit breaker shared rule",
  allSource.includes("CIRCUIT_FAILURE_THRESHOLD")
  && allSource.includes("loadProviderCircuit")
  && allSource.includes("circuitState")
  && allSource.includes("manualProbe"));
check("stage5 SLO observability and snapshot-age alerts",
  allSource.includes("sloAlerts")
  && allSource.includes("snapshot-sla:")
  && allSource.includes("telemetry24h")
  && allSource.includes("SLO (단계 5"));
check("separation check wired into gate",
  packageJson.scripts?.["separation-check"] === "bun scripts/separation-check.ts"
  && (packageJson.scripts?.["build:gate"] ?? "").includes("separation-check"));

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("All static checks passed");
