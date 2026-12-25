// Scoped invalidation + version-token polling (structure remediation
// P0-2). Mutations invalidate only the query keys their change can
// affect instead of the whole cache, and the 60-second dashboard /
// alerts polls send the last version token so an unchanged store
// answers with a few dozen bytes instead of the full payload.
//
// Key lists mirror server/src/invalidate.ts — keep the two in sync.

import type { QueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { AlertsData, Dashboard } from "./lib";
import type { ApiResponse } from "./api";

export type OperationsData = Extract<
  ApiResponse<typeof api, "getOperations">, { unchanged: false }>;

export const NEWS_KEYS = [
  "dashboard", "alerts", "news-archive", "news-detail",
  "news-politics", "news-world", "news-companies", "tickerNews",
] as const;

export const COLLECTION_KEYS = [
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
  "quarantineQueue", "securityMaster", "gradeHistory", "attributeHistory",
] as const;

export const WATCHLIST_KEYS = [
  "dashboard", "alerts", "calendar", "calendar-earnings", "screener",
] as const;

/** Invalidate the named query-key prefixes; returns the refetch promise. */
export function invalidateKeys(
  queryClient: QueryClient,
  keys: readonly string[],
): Promise<void> {
  return Promise.all(
    keys.map((key) => queryClient.invalidateQueries({ queryKey: [key] })),
  ).then(() => undefined);
}

// Last full payload per poll. Returning the identical object on an
// unchanged poll also skips re-rendering the whole shell.
let dashboardCache: Dashboard | null = null;
let alertsCache: AlertsData | null = null;

// Stage 3 first-load split: the shell first renders from the lite
// payload (top news, indicator summaries without sparklines, fewer
// policy rows — a fraction of the ~213KB full payload on a phone),
// then the full payload loads deferred and takes over. Polling runs
// on the full query with the version token.
export async function fetchDashboardLite(): Promise<Dashboard> {
  const result = await api.getDashboard({ detail: "lite" });
  if (result.unchanged) throw new Error("대시보드 응답이 비어 있습니다.");
  return result;
}

export async function fetchDashboard(): Promise<Dashboard> {
  const result = await api.getDashboard(
    dashboardCache
      ? { ifVersion: dashboardCache.version, detail: "full" }
      : { detail: "full" },
  );
  if (result.unchanged) {
    if (dashboardCache) return dashboardCache;
    const full = await api.getDashboard({ detail: "full" });
    if (full.unchanged) throw new Error("대시보드 응답이 비어 있습니다.");
    dashboardCache = full;
    return full;
  }
  dashboardCache = result;
  return result;
}

let operationsCache: OperationsData | null = null;

/** Operations poll with version token (stage 3): unchanged = tiny. */
export async function fetchOperations(): Promise<OperationsData> {
  const result = await api.getOperations(
    operationsCache ? { ifVersion: operationsCache.version } : {},
  );
  if (result.unchanged) {
    if (operationsCache) return operationsCache;
    const full = await api.getOperations({});
    if (full.unchanged) throw new Error("운영 응답이 비어 있습니다.");
    operationsCache = full;
    return full;
  }
  operationsCache = result;
  return result;
}

export async function fetchAlerts(): Promise<AlertsData> {
  const result = await api.getAlerts(
    alertsCache ? { ifVersion: alertsCache.version } : {},
  );
  if (result.unchanged) {
    if (alertsCache) return alertsCache;
    const full = await api.getAlerts({});
    if (full.unchanged) throw new Error("알림 응답이 비어 있습니다.");
    alertsCache = full;
    return full;
  }
  alertsCache = result;
  return result;
}
