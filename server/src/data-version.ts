// Version tokens for the 60-second dashboard/alerts polls (P0-2).
//
// The open page re-reads stored data every minute. Without a token,
// every poll resends the full dashboard payload (~210KB) and rebuilds
// alerts even when no collection ran in between. Each token is a hash
// of cheap aggregate fingerprints (counts, max timestamps, small-table
// concatenations) over exactly the tables the response is derived
// from, computed in one SQL statement. The client sends its last
// token back; on a match the action returns { unchanged: true } and
// the client keeps its cached payload, so an idle poll costs one
// small aggregate query and a few dozen bytes.
//
// Fingerprints err toward changing: a false change only costs one
// full refetch, while a missed change would leave a stale screen.
// Operation runs are included as a safety net so any recorded
// collection moves the token even if a source table was missed below.
// Price fingerprints read the raw price_history table (not the
// canonical view) on purpose: any source row landing moves the token.

import type { Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";

/** Two independent FNV-1a 32-bit hashes; token stays short and opaque. */
function hashToken(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x811c9dc5) >>> 0;
  }
  return `v1.${raw.length}.${h1.toString(16)}.${h2.toString(16)}`;
}

async function fingerprint(ctx: Ctx, query: ReturnType<typeof sql>): Promise<string> {
  const rows = await ctx.db<typeof schema>().all<{ v: string | null }>(query);
  return hashToken(rows[0]?.v ?? "");
}

// Shared fragments. Timestamps are integer ms; sums are rounded so
// float noise cannot churn the token without a real value change.
const NEWS_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':' || coalesce(max(id), 0)
  FROM news_events)`;
const USER_STATE_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':'
    || coalesce(sum(read), 0) || ':' || coalesce(sum(bookmarked), 0)
  FROM user_state)`;
const QUOTES_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(fetched_at), 0) || ':'
    || coalesce(round(sum(coalesce(price, 0)) * 1000), 0) || ':'
    || coalesce(round(sum(coalesce(change_percent, 0)) * 1000), 0)
  FROM quotes)`;
const WATCHLIST_FP = sql`(
  SELECT coalesce(group_concat(ticker, ','), '')
  FROM (SELECT ticker FROM watchlist ORDER BY ticker))`;
// max(id)/max(finished_at) only: count(*) scanned the whole index on
// every poll for no extra signal — a new run always raises max(id),
// and a finishing run raises max(finished_at) (2026-12-24 lightening).
const RUNS_FP = sql`(
  SELECT coalesce(max(id), 0) || ':' || coalesce(max(finished_at), 0)
  FROM operation_runs)`;
const JOB_STATE_FP = sql`(
  SELECT coalesce(group_concat(
    job_key || ':' || enabled || ':' || auto_paused || ':' || consecutive_failures
      || ':' || coalesce(paused_until, 0), ','), '')
  FROM (SELECT * FROM operation_job_state ORDER BY job_key))`;

/**
 * Token over every table getDashboard reads: news (+sources, claims,
 * updates, read/bookmark state, ingest settings, last run), indicator
 * series/observations, quotes and their price-history bars, policy
 * events, provider status, and the watchlist. The dashboard payload
 * is purely stored-data derived (no wall-clock fields), so an equal
 * token means an identical payload.
 */
export async function dashboardDataVersion(ctx: Ctx): Promise<string> {
  return fingerprint(ctx, sql`
    SELECT
      ${NEWS_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0) FROM news_sources) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0) FROM news_claims) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0) FROM news_updates) || '|' ||
      ${USER_STATE_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0) || ':' || coalesce(max(fetched_at), 0)
       FROM policy_events) || '|' ||
      ${QUOTES_FP} || '|' ||
      -- Recent bars only (2026-12-24 lightening): summing close over
      -- every stored bar of the quote symbols scanned ~100k+ index
      -- rows per poll. Period returns/sparklines derive from recent
      -- bars, and any older-bar rewrite arrives through a recorded
      -- collection, which moves RUNS_FP below.
      (SELECT coalesce(max(date), '') || ':'
         || coalesce(round(sum(close) * 100), 0)
       FROM price_history
       WHERE symbol IN (SELECT symbol FROM quotes)
         AND date >= date('now', '-45 days')) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM indicator_series) || '|' ||
      -- max(id) only: count(*) over ~414k observations was a full
      -- index scan per poll; inserts raise max(id), revisions arrive
      -- via recorded collections (RUNS_FP) and series updated_at.
      (SELECT coalesce(max(id), 0) FROM indicator_observations) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(last_attempt_at), 0) || ':'
         || coalesce(max(last_success_at), 0) || ':' || coalesce(sum(item_count), 0)
       FROM provider_status) || '|' ||
      ${WATCHLIST_FP} || '|' ||
      coalesce((SELECT value FROM settings WHERE key = 'news_last_ingest_at'), '') || '|' ||
      coalesce((SELECT value FROM settings WHERE key = 'news_last_run_note'), '') || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0) FROM news_runs) || '|' ||
      ${RUNS_FP}
    AS v
  `);
}

/**
 * Token over the tables buildAlerts reads (alert settings/seen,
 * quotes, news, read state, calendar, watchlist, job state/runs,
 * universe grades and latest bar date). Alerts also carry
 * wall-clock-derived text (release lead time, stale age, market
 * label), so the token includes the market open state and a 2-minute time
 * bucket: unchanged polls inside a bucket return the tiny response,
 * and time-derived text refreshes at least every bucket.
 */
export async function alertsDataVersion(ctx: Ctx, marketLabel: string): Promise<string> {
  const base = await fingerprint(ctx, sql`
    SELECT
      coalesce((SELECT value FROM settings WHERE key = 'alert_settings_v1'), '') || '|' ||
      coalesce((SELECT value FROM settings WHERE key = 'alert_seen_v1'), '') || '|' ||
      ${QUOTES_FP} || '|' ||
      ${NEWS_FP} || '|' ||
      ${USER_STATE_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM calendar_events) || '|' ||
      ${WATCHLIST_FP} || '|' ||
      ${JOB_STATE_FP} || '|' ||
      ${RUNS_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(round(sum(coalesce(market_cap, 0))), 0)
       FROM universe_members WHERE active = 1) || '|' ||
      coalesce((SELECT max(date) FROM price_history
                WHERE symbol IN (SELECT symbol FROM quotes)), '')
    AS v
  `);
  const bucket = Math.floor(Date.now() / 120_000);
  return `${base}.${bucket}.${marketLabel}`;
}

/**
 * Token over the tables getOperations reads (job state/runs, provider
 * status/logs, snapshots, shell state, weekly report). Stage 3:
 * the operations 60-second poll sends its last token and an
 * unchanged store answers { unchanged: true } instead of resending
 * the full operations payload every minute. A 2-minute bucket keeps
 * wall-clock-derived ages/next-eligible text from freezing.
 */
export async function operationsDataVersion(ctx: Ctx): Promise<string> {
  const base = await fingerprint(ctx, sql`
    SELECT ${RUNS_FP} || '|' || ${JOB_STATE_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(last_attempt_at), 0)
         || ':' || coalesce(max(last_success_at), 0) || ':' || coalesce(sum(item_count), 0)
       FROM provider_status) || '|' ||
      (SELECT coalesce(max(id), 0) FROM provider_logs) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(computed_at), 0) FROM analysis_snapshots) || '|' ||
      coalesce((SELECT value FROM settings WHERE key = 'shell_state_v1'), '') || '|' ||
      coalesce((SELECT value FROM settings WHERE key = 'operations_pilot_started_at'), '') || '|' ||
      (SELECT coalesce(max(id), 0) FROM weekly_reports) || '|' ||
      (SELECT count(*) FROM bills) || '|' ||
      (SELECT coalesce(max(acceptance_datetime), '') FROM filings) || '|' ||
      ${NEWS_FP} || '|' || ${QUOTES_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM calendar_events)
    AS v
  `);
  const bucket = Math.floor(Date.now() / 120_000);
  return `${base}.${bucket}`;
}
