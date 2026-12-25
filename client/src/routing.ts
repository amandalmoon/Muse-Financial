// P1-4 hash routing. The URL hash is the navigation record:
//   #/home  #/markets/SPY  #/indicators/fred:DGS10
//   #/companies/NVDA  #/terminal/portfolio  #/reports/macro
//   #/regimes  #/connect  #/politics  #/calendar  #/roadmap
//   #/freedata  #/archive  #/alerts  #/sources  #/institute
// A hash present at load is a deep link and wins over the server-
// canonical shell state and its localStorage cache; every navigation
// writes the hash so refresh restores the same screen and the
// browser back/forward buttons walk the screens actually visited.
// Pure functions only (no React/DOM) so scripts/routing-check.ts can
// round-trip them in the build gate.

export type ScreenId =
  | "home"
  | "markets"
  | "indicators"
  | "regimes"
  | "connect"
  | "politics"
  | "companies"
  | "reports"
  | "institute"
  | "calendar"
  | "terminal"
  | "roadmap"
  | "freedata"
  | "forecast"
  | "archive"
  | "alerts"
  | "sources";

export const SCREEN_IDS: ScreenId[] = [
  "home", "markets", "indicators", "regimes", "connect", "politics",
  "companies", "reports", "institute", "calendar", "terminal",
  "roadmap", "freedata", "forecast", "archive", "alerts", "sources",
];

// Mirrors TerminalTab in terminal.tsx (lazy-loaded, so not imported
// here) and SHELL_TERMINAL_TABS in server/src/shell-state.ts.
export type TerminalTabId =
  | "screener" | "overlay" | "portfolio" | "yield" | "derivatives"
  | "practitioner" | "marketPractitioner";
export const TERMINAL_TAB_IDS: TerminalTabId[] = [
  "screener", "overlay", "portfolio", "yield", "derivatives",
  "practitioner", "marketPractitioner",
];

export type ReportId = "daily" | "macro" | "risk";
export const REPORT_IDS: ReportId[] = ["daily", "macro", "risk"];

/** Full shell route: the screen plus every remembered selection, so
 * a route alone can restore the shell and be saved as canonical
 * state. Params irrelevant to the current screen keep their last
 * values (returning to companies reopens the same ticker). */
export interface ShellRoute {
  screen: ScreenId;
  ticker: string;
  indicatorId: string | null;
  marketSymbol: string;
  terminalTab: TerminalTabId;
  reportId: ReportId;
}

export const DEFAULT_ROUTE: ShellRoute = {
  screen: "home",
  ticker: "NVDA",
  indicatorId: null,
  marketSymbol: "SPY",
  terminalTab: "screener",
  reportId: "daily",
};

const TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9.\-^=]{0,11}$/;
// Indicator ids look like "fred:DGS10" / "bea:PCE_PRICE_M".
const INDICATOR_RE = /^[A-Za-z0-9][A-Za-z0-9:_\-.]{0,79}$/;

export function isScreenId(value: unknown): value is ScreenId {
  return typeof value === "string"
    && (SCREEN_IDS as string[]).includes(value);
}
export function isTerminalTabId(value: unknown): value is TerminalTabId {
  return typeof value === "string"
    && (TERMINAL_TAB_IDS as string[]).includes(value);
}
export function isReportId(value: unknown): value is ReportId {
  return typeof value === "string"
    && (REPORT_IDS as string[]).includes(value);
}
export function validTicker(value: unknown): string | null {
  return typeof value === "string" && TICKER_RE.test(value.trim())
    ? value.trim().toUpperCase()
    : null;
}
export function validIndicatorId(value: unknown): string | null {
  return typeof value === "string" && INDICATOR_RE.test(value.trim())
    ? value.trim()
    : null;
}

/** Parse a location.hash into a partial route over `base` (the
 * remembered selections fill params the hash does not carry).
 * Returns null for an empty/unknown hash so the caller can fall
 * back to canonical state instead of guessing a screen. */
export function parseHash(hash: string, base: ShellRoute): ShellRoute | null {
  const raw = hash.replace(/^#\/?/, "").replace(/\/+$/, "");
  if (raw === "") return null;
  const [head, ...rest] = raw.split("/");
  if (!isScreenId(head)) return null;
  const param = rest.length > 0 ? safeDecode(rest.join("/")) : null;
  const route: ShellRoute = { ...base, screen: head };
  if (param !== null && param !== "") {
    if (head === "companies") {
      const ticker = validTicker(param);
      if (ticker) route.ticker = ticker;
    } else if (head === "markets") {
      const symbol = validTicker(param);
      if (symbol) route.marketSymbol = symbol;
    } else if (head === "indicators") {
      const id = validIndicatorId(param);
      if (id) route.indicatorId = id;
    } else if (head === "terminal") {
      if (isTerminalTabId(param)) route.terminalTab = param;
    } else if (head === "reports") {
      if (isReportId(param)) route.reportId = param;
    }
    // Other screens take no param; an extra segment is ignored
    // rather than failing the whole deep link.
  }
  return route;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Format a route as a hash. Only the param belonging to the
 * current screen is written, keeping URLs short and stable. */
export function formatHash(route: ShellRoute): string {
  switch (route.screen) {
    case "companies":
      return `#/companies/${encodeURIComponent(route.ticker)}`;
    case "markets":
      return `#/markets/${encodeURIComponent(route.marketSymbol)}`;
    case "indicators":
      return route.indicatorId
        ? `#/indicators/${encodeURIComponent(route.indicatorId).replace(/%3A/g, ":")}`
        : "#/indicators";
    case "terminal":
      return `#/terminal/${route.terminalTab}`;
    case "reports":
      return `#/reports/${route.reportId}`;
    default:
      return `#/${route.screen}`;
  }
}

/** Validate an untrusted record (localStorage cache / server state)
 * into a route over the defaults, field by field. */
export function routeFromRecord(value: unknown): ShellRoute {
  if (typeof value !== "object" || value === null) return { ...DEFAULT_ROUTE };
  const w = value as Record<string, unknown>;
  return {
    screen: isScreenId(w.screen) ? w.screen : DEFAULT_ROUTE.screen,
    ticker: validTicker(w.ticker) ?? DEFAULT_ROUTE.ticker,
    indicatorId: validIndicatorId(w.indicatorId),
    marketSymbol: validTicker(w.marketSymbol) ?? DEFAULT_ROUTE.marketSymbol,
    terminalTab: isTerminalTabId(w.terminalTab)
      ? w.terminalTab
      : DEFAULT_ROUTE.terminalTab,
    reportId: isReportId(w.reportId) ? w.reportId : DEFAULT_ROUTE.reportId,
  };
}
