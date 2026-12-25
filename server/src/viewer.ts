// Shared-viewer guard for the initial-load path (2026-12-25 report:
// a shared viewer opening the space read-only saw only the dashboard
// load-error banner while the owner's screen loaded fine).
//
// Read actions must not attempt database writes when the caller is a
// shared (non-owner) viewer: view access blocks writes at the
// runtime, and even with use access a mere page open must not mutate
// the owner's derived state (snapshot cache, canonical shell state,
// telemetry/error logs). Owner page loads and viewer-less calls
// (schedules, the owner's Muse) keep the previous behavior, so the
// caches stay warm from the owner's own use and collection jobs.
import type { Ctx } from "@hatch/space-sdk";

/** True when a verified viewer is present and is not the owner. */
export function isNonOwnerViewer(ctx: Ctx): boolean {
  return ctx.viewer !== undefined && ctx.viewer.isOwner !== true;
}
