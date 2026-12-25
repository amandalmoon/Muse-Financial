// Pure stale-while-revalidate decision (separation plan stage 2),
// SDK-free so the isolated gate test can exercise it on any
// checkout. snapshot-cache.ts applies the decision to stored rows.

export type SnapshotServeDecision =
  /** Serve the stored payload (fresh or stale last-good). */
  | "serve-stored"
  /** Nothing stored: compute read-only, do not persist. */
  | "compute-live"
  /** Materialization path: recompute and persist. */
  | "compute-materialize";

export function decideSnapshotServe(input: {
  exists: boolean;
  fingerprintMatches: boolean;
  mayMaterialize: boolean;
}): SnapshotServeDecision {
  if (input.exists && (input.fingerprintMatches || !input.mayMaterialize)) {
    return "serve-stored";
  }
  return input.mayMaterialize ? "compute-materialize" : "compute-live";
}
