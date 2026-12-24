// Shell navigation-state helpers (split out of design.tsx): the
// localStorage instant-paint cache, route comparison, and the
// restore-gate constants. The shell component in design.tsx owns
// the state machine; this module owns the storage format.

import { DEFAULT_ROUTE, routeFromRecord, type ShellRoute } from "./routing";

// P1-4: navigation state has one canonical store (the server, via
// getShellState/saveShellState) and one navigation record (the URL
// hash, routing.ts). localStorage "fm-workspace" is only an
// instant-paint cache stamped with the server version it came from
// and a pending flag while a save is in flight. Precedence at load:
// hash deep link > pending cache (unsaved last navigation) > server
// canonical state (when its version is at least the cache's) > cache.
//
// Restoration is a first-paint decision (2026-12-25 fix). App
// prefetches getShellState in parallel with the dashboard, so the
// canonical route is normally decided in the shell's initial state,
// before anything paints. The one case with no trustworthy first
// paint (no hash, no cache, canonical read still in flight) holds
// the content area behind a short restore gate instead of painting
// a guessed home screen. A canonical route that arrives after a
// different screen has painted — or after the user has started
// scrolling/clicking — never swaps the screen under the user; it
// defers, leaving the canonical pointer untouched so the next open
// can still restore it before first paint, and the user's next
// navigation saves their actual choice. Before this, the read only
// started once the shell mounted (after the dashboard landed), so
// the main screen painted, then jumped to the restored screen
// seconds later with no click.
export interface ShellCache { route: ShellRoute; version: number; pending: boolean; exists: boolean }

export function readShellCache(): ShellCache {
  try {
    const raw = localStorage.getItem("fm-workspace");
    if (!raw) return { route: { ...DEFAULT_ROUTE }, version: 0, pending: false, exists: false };
    const parsed: unknown = JSON.parse(raw);
    const record = (typeof parsed === "object" && parsed !== null)
      ? parsed as Record<string, unknown>
      : {};
    return {
      route: routeFromRecord(parsed),
      version: typeof record.version === "number" && record.version >= 0
        ? Math.floor(record.version) : 0,
      pending: record.pending === true,
      exists: true,
    };
  } catch {
    return { route: { ...DEFAULT_ROUTE }, version: 0, pending: false, exists: false };
  }
}

export function writeShellCache(route: ShellRoute, version: number, pending: boolean) {
  try {
    localStorage.setItem("fm-workspace", JSON.stringify({ ...route, version, pending }));
  } catch {
    // The cache is a convenience; canonical state is on the server.
  }
}

export function sameRoute(a: ShellRoute, b: ShellRoute): boolean {
  return a.screen === b.screen && a.ticker === b.ticker
    && a.indicatorId === b.indicatorId && a.marketSymbol === b.marketSymbol
    && a.terminalTab === b.terminalTab && a.reportId === b.reportId;
}

// How long the content area may wait for the canonical read when
// there is no cache to paint. Past this, the guessed screen paints
// and a late canonical route defers instead of replacing it; a slow
// read must not hold the page hostage (measured outliers ran
// 4.6-10.1s, which is exactly the reported late swap).
export const RESTORE_GATE_MS = 2_000;

export interface PrefetchedShellState {
  exists: boolean;
  version: number;
  route: ShellRoute;
}

/** Validate the getShellState result App prefetched, if it landed
 * before the shell mounted. */
export function prefetchedShellState(value: unknown): PrefetchedShellState | null {
  if (typeof value !== "object" || value === null) return null;
  const w = value as Record<string, unknown>;
  if (typeof w.exists !== "boolean" || typeof w.version !== "number") return null;
  return { exists: w.exists, version: w.version, route: routeFromRecord(value) };
}
