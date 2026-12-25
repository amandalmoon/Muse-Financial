// Scoped query invalidation (structure remediation P0-2).
//
// Every mutation used to invalidate the whole client query cache, so a
// bookmark toggle or a skipped 5-minute quote gate refetched every
// mounted query, including the ~210KB dashboard. Mutations now name
// the data domains they can change; only those query keys (prefix
// match, so ["news-archive"] covers every filter variant) refetch on
// open pages. Keys not named stay cached until their staleTime or the
// 60-second dashboard/alerts poll (which is version-token gated, see
// data-version.ts) picks the change up.
//
// The client mirrors these lists for its own post-mutation
// invalidation in client/src/query-scope.ts — keep the two in sync.

import type { Ctx } from "@hatch/space-sdk";

export const INVALIDATE_SCOPES = {
  dashboard: ["dashboard"],
  alerts: ["alerts"],
  operations: ["operations", "sources", "securityMaster", "gradeHistory", "attributeHistory", "observability"],
  news: [
    "dashboard", "alerts", "news-archive", "news-detail",
    "news-politics", "news-world", "news-companies", "tickerNews",
  ],
  quotes: [
    "dashboard", "alerts", "pricePanel", "priceChart", "fullUniverse", "fullUniverseChart",
    "top500", "top500Chart", "screener", "practitionerStock",
    "practitionerMarket", "portfolio", "portfolioOptimization", "overlay",
    "totalReturn", "connect-stats",
  ],
  indicators: [
    "dashboard", "indicator", "indicatorSeries", "analysis", "regimes",
    "historicalStats", "data-catalog", "coverage", "yieldCredit",
    "policyLiquidity",
  ],
  policy: ["dashboard", "policy", "bills"],
  calendar: ["calendar", "calendar-earnings", "alerts"],
  sec: ["sec-state", "secState", "secStream", "sources"],
  financials: [
    "companyFinancials", "financialCoverage", "coverage", "screener",
    "practitionerStock", "quarantineQueue",
  ],
  universe: [
    "fullUniverse", "fullUniverseChart", "top500", "top500Chart",
    "financialCoverage", "screener", "practitionerMarket", "alerts",
  ],
  watchlist: ["dashboard", "alerts", "calendar", "calendar-earnings", "screener"],
  vintages: ["vintages", "indicator", "indicatorSeries"],
  freedata: ["freeDataOverview", "cotHistory", "manager13f", "tickerFreeData", "screener"],
  portfolio: ["portfolioLedger", "portfolio", "portfolioOptimization"],
  terminal: ["terminalState", "workspaceLayout"],
  research: ["researchWorkspace"],
  institute: ["instituteWorkspace"],
  intelligence: ["intelligenceWorkspace", "agentRuns", "researchTools"],
  empirical: ["empiricalWorkspace", "intelligenceWorkspace"],
  quarantine: ["quarantineQueue", "screener", "practitionerStock"],
  consensus: ["consensus", "policyLiquidity", "optionChainStatus"],
  annotations: ["chartAnnotations"],
  forecast: ["forecastLoop", "emptyLoopStatus"],
  adjusted: ["adjustedCoverage", "totalReturn", "portfolio", "priceChart"],
  coverage: ["coverage", "data-catalog", "financialCoverage"],
  history: ["historicalEvents", "regimes", "historicalStats"],
  // A full provider collection can touch any collected-data screen, but
  // never the research layers, terminal/portfolio user state, or
  // workspace layout.
  collection: [
    "dashboard", "alerts", "operations", "sources", "news-archive",
    "news-detail", "news-politics", "news-world", "news-companies",
    "tickerNews", "pricePanel", "priceChart", "fullUniverse", "fullUniverseChart",
    "top500", "top500Chart", "screener", "practitionerStock",
    "practitionerMarket", "portfolio", "portfolioOptimization", "overlay",
    "totalReturn", "connect-stats", "indicator", "indicatorSeries",
    "analysis", "regimes", "historicalStats", "historicalEvents",
    "data-catalog", "coverage", "yieldCredit", "policyLiquidity",
    "policy", "bills", "calendar", "calendar-earnings", "sec-state",
    "secState", "secStream", "companyFinancials", "financialCoverage",
    "vintages", "freeDataOverview", "cotHistory", "manager13f",
    "tickerFreeData", "adjustedCoverage", "consensus", "optionChainStatus",
    "quarantineQueue",
  ],
} as const;

export type InvalidateScope = keyof typeof INVALIDATE_SCOPES;

/** Invalidate only the named domains on open pages. */
export function invalidate(ctx: Ctx, ...scopes: InvalidateScope[]): void {
  const keys = [...new Set(scopes.flatMap((scope) => INVALIDATE_SCOPES[scope]))];
  ctx.invalidateQueries({ queryKeys: keys.map((key) => [key]) });
}
