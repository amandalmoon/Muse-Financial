// Client bundle for the space.
//
// Bundling is owned by the SDK so every space produces an identical
// production-mode React bundle. See @hatch/space-sdk/build for the
// canonical Bun.build() configuration (entrypoint, outdir, NODE_ENV
// define, asset naming, tailwind plugin).
//
// Build gate (P0-1, 2026-12-23; regression bundle 2026-12-24): the
// static checks, formula regression checks and routing checks run
// before bundling, whichever entry point is used — this file
// directly, `bun run build:client`, `bun run build:server` (package
// script chains the same gate), or `bun run build` (gate once, then
// both bundles; FM_SKIP_BUILD_GATE=1 marks that the parent build
// already ran the gate so it is not repeated). A failing check exits
// non-zero so a regression cannot ship through any entry point.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClient } from "@hatch/space-sdk/build";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gateScripts = process.env.FM_SKIP_BUILD_GATE === "1"
  ? []
  : ["scripts/check.mjs", "scripts/formula-check.ts", "scripts/routing-check.ts", "scripts/forecast-check.ts"];
for (const script of gateScripts) {
  const result = spawnSync(process.execPath, [join(root, script)], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error(`Build gate failed: ${script} exited ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

await buildClient();
