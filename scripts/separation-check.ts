// Separation plan stages 1-5 isolated checks (run via build gate).
// Exercises the real pure decision functions: circuit breaker
// open/half-open/closed + backoff schedule, and the
// stale-while-revalidate serve decision. No DB, no network, no
// SDK runtime — safe on a plain checkout (Windows included).
import { circuitBackoffMs, circuitStatus } from "../server/src/circuit-breaker";
import { decideSnapshotServe } from "../server/src/snapshot-policy";

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures += 1;
};

const now = 1_800_000_000_000;
const fail = (agoMs: number) => ({ ok: false, atMs: now - agoMs });
const okAt = (agoMs: number) => ({ ok: true, atMs: now - agoMs });

// Closed: fewer than 3 consecutive failures.
check("circuit closed under threshold",
  circuitStatus([fail(1000), fail(2000), okAt(3000)], now).state === "closed");
check("circuit closed after success",
  circuitStatus([okAt(1000), fail(2000), fail(3000), fail(4000)], now).state === "closed");

// Open: 3 consecutive failures, backoff not yet elapsed.
const open = circuitStatus([fail(60_000), fail(120_000), fail(180_000), okAt(240_000)], now);
check("circuit opens at 3 consecutive failures", open.state === "open");
check("circuit reports last success", open.lastSuccessAt === new Date(now - 240_000).toISOString());
check("circuit retryAt = last failure + 15m backoff",
  open.retryAt === new Date(now - 60_000 + 15 * 60_000).toISOString());

// Half-open: backoff elapsed, one probe allowed.
const halfOpen = circuitStatus(
  [fail(16 * 60_000), fail(17 * 60_000), fail(18 * 60_000)], now);
check("circuit half-open after backoff", halfOpen.state === "half-open");

// Backoff grows with failures and caps at 240 minutes.
check("backoff schedule 15/30/60/120/240 capped",
  circuitBackoffMs(3) === 15 * 60_000
  && circuitBackoffMs(4) === 30 * 60_000
  && circuitBackoffMs(5) === 60 * 60_000
  && circuitBackoffMs(6) === 120 * 60_000
  && circuitBackoffMs(7) === 240 * 60_000
  && circuitBackoffMs(20) === 240 * 60_000);

// One source's failures do not open another source's circuit:
// the decision is per-outcome-list, and a healthy list stays closed
// while a failing list is open at the same instant.
check("circuit isolation between sources",
  circuitStatus([okAt(1000)], now).state === "closed" && open.state === "open");

// SWR serve decision (stage 2).
check("swr fresh snapshot served",
  decideSnapshotServe({ exists: true, fingerprintMatches: true, mayMaterialize: false }) === "serve-stored");
check("swr stale last-good served on read (no recompute, no write)",
  decideSnapshotServe({ exists: true, fingerprintMatches: false, mayMaterialize: false }) === "serve-stored");
check("swr missing snapshot computes live read-only",
  decideSnapshotServe({ exists: false, fingerprintMatches: false, mayMaterialize: false }) === "compute-live");
check("swr materialization recomputes stale snapshot",
  decideSnapshotServe({ exists: true, fingerprintMatches: false, mayMaterialize: true }) === "compute-materialize");
check("swr materialization reuses fresh snapshot",
  decideSnapshotServe({ exists: true, fingerprintMatches: true, mayMaterialize: true }) === "serve-stored");

if (failures > 0) {
  console.error(`${failures} separation check(s) failed`);
  process.exit(1);
}
console.log("All separation checks passed");
