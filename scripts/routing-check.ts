// P1-4 routing regression checks (build gate, client/build.mjs).
// Hash routes must round-trip for every screen/param combination,
// deep links must override remembered selections only where they
// carry a param, and malformed hashes must fall back (null) instead
// of guessing a screen.
import {
  DEFAULT_ROUTE, SCREEN_IDS, formatHash, parseHash, routeFromRecord,
  type ShellRoute,
} from "../client/src/routing";

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures += 1;
};

const base: ShellRoute = {
  screen: "home", ticker: "NVDA", indicatorId: "fred:DGS10",
  marketSymbol: "SPY", terminalTab: "screener", reportId: "daily",
};

// Every screen round-trips through format -> parse.
for (const screen of SCREEN_IDS) {
  const route: ShellRoute = { ...base, screen };
  const parsed = parseHash(formatHash(route), { ...DEFAULT_ROUTE });
  check(`round-trip #/${screen}`,
    parsed !== null && parsed.screen === screen
    && formatHash(parsed) === formatHash(route));
}

// Params land on the right field and leave the rest remembered.
const company = parseHash("#/companies/AAPL", base);
check("company deep link", company?.ticker === "AAPL" && company.marketSymbol === "SPY");
const indicator = parseHash("#/indicators/bea:PCE_PRICE_M", base);
check("indicator deep link keeps colon id",
  indicator?.indicatorId === "bea:PCE_PRICE_M"
  && formatHash(indicator) === "#/indicators/bea:PCE_PRICE_M");
const market = parseHash("#/markets/QQQ", base);
check("market deep link", market?.marketSymbol === "QQQ" && market.ticker === "NVDA");
const terminal = parseHash("#/terminal/portfolio", base);
check("terminal tab deep link", terminal?.terminalTab === "portfolio");
const report = parseHash("#/reports/macro", base);
check("report deep link", report?.reportId === "macro");
check("param-less screen keeps selections",
  parseHash("#/calendar", base)?.ticker === "NVDA");

// Malformed input falls back instead of guessing.
check("empty hash is null", parseHash("", base) === null && parseHash("#", base) === null);
check("unknown screen is null", parseHash("#/nope", base) === null);
check("bad ticker param ignored, screen kept",
  parseHash("#/companies/<script>", base)?.ticker === "NVDA");
check("bad terminal tab ignored",
  parseHash("#/terminal/nope", base)?.terminalTab === "screener");
check("lowercase ticker normalized",
  parseHash("#/companies/brk.b", base)?.ticker === "BRK.B");

// Untrusted records (cache/server) validate field by field; the
// pre-P1-4 cache shape (no terminalTab/reportId/version) still reads.
const legacy = routeFromRecord({
  screen: "companies", ticker: "MSFT", indicatorId: null, marketSymbol: "DIA",
});
check("legacy cache record reads",
  legacy.screen === "companies" && legacy.ticker === "MSFT"
  && legacy.terminalTab === "screener" && legacy.reportId === "daily");
check("garbage record defaults",
  routeFromRecord("x").screen === "home"
  && routeFromRecord({ screen: "nope", ticker: 3 }).ticker === "NVDA");

if (failures > 0) {
  console.error(`${failures} routing check(s) failed`);
  process.exit(1);
}
console.log("All routing checks passed");
