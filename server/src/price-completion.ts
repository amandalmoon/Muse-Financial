// Stage 2 price completion (2026-12-24): core/extended adjusted-price
// rotation. Split out of providers.ts to respect its line budget; the
// Yahoo chart collector itself stays in providers.ts.
import type { Ctx } from "@hatch/space-sdk";
import { eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { collectYahooHistory, type YahooCollectResult } from "./providers";

// --- Stage 2 price completion: core/extended adjusted-price rotation ---
// Aligns daily bars (gap-fill), adjusted closes and corporate actions
// for core/extended grades from the same Yahoo chart call. A symbol is
// incomplete when it has no adjusted rows, its latest adjusted date is
// over 7 days old, its depth is under ~4 years (1000 rows) and it was
// not fetched in the last 7 days, or it has not been refreshed in 30
// days (adjclose history is revised at every dividend, so a monthly
// refresh keeps total-return series accurate). Complete-and-fresh
// symbols are skipped, so the chunk shrinks to a maintenance trickle
// once the grades are filled. Attempt timestamps for symbols Yahoo
// cannot serve are kept in settings so a permanently failing ticker
// cannot block the rotation head; it is retried after 24h.
export interface PriceCompletionResult extends YahooCollectResult {
  remainingIncomplete: number;
  symbols: string[];
}

const PRICE_COMPLETION_ATTEMPTS_KEY = "price_completion_attempts";

export async function collectPriceCompletionChunk(
  ctx: Ctx,
  limit: number,
  grades: ("core" | "extended")[] = ["core", "extended"],
): Promise<PriceCompletionResult> {
  const db = ctx.db<typeof schema>();
  const nowMs = Date.now();
  const gradeList = grades.map((g) => `'${g}'`).join(", ");
  const candidates = await db.all<{
    symbol: string; grade: string; marketCap: number | null;
    adjRows: number; adjLatest: string | null; adjFetched: number | null;
  }>(sql`
    SELECT u.symbol AS symbol,
      coalesce(u.grade, u.provisional_grade) AS grade,
      u.market_cap AS marketCap,
      coalesce(a.rows, 0) AS adjRows,
      a.latest AS adjLatest,
      a.fetched AS adjFetched
    FROM universe_members u
    LEFT JOIN (
      SELECT symbol, count(*) AS rows, max(date) AS latest,
        max(fetched_at) AS fetched
      FROM adjusted_prices GROUP BY symbol
    ) a ON a.symbol = u.symbol
    WHERE u.listed = 1 AND u.security_type IN ('common', 'adr')
      AND coalesce(u.grade, u.provisional_grade) IN (${sql.raw(gradeList)})
      AND (
        a.symbol IS NULL
        OR (a.latest < date('now', '-7 days') AND a.fetched < ${nowMs - 86400_000})
        OR (a.rows < 1000 AND a.fetched < ${nowMs - 7 * 86400_000})
        OR a.fetched < ${nowMs - 30 * 86400_000}
      )
    ORDER BY CASE coalesce(u.grade, u.provisional_grade)
        WHEN 'core' THEN 0 ELSE 1 END,
      coalesce(a.rows, 0) ASC, u.market_cap DESC`);
  const attemptRows = await db.select().from(schema.settings)
    .where(eq(schema.settings.key, PRICE_COMPLETION_ATTEMPTS_KEY))
    .catch(() => []);
  let attempts: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(attemptRows[0]?.value ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      attempts = parsed as Record<string, number>;
    }
  } catch { attempts = {}; }
  const eligible = candidates.filter(
    (c) => (attempts[c.symbol] ?? 0) < nowMs - 86400_000,
  );
  const picked = (eligible.length > 0 ? eligible : candidates)
    .slice(0, Math.max(1, limit));
  const symbols = picked.map((c) => c.symbol);
  const lanes: string[][] = [[], [], [], []];
  symbols.forEach((symbol, i) => lanes[i % 4]?.push(symbol));
  const parts = await Promise.all(lanes
    .filter((lane) => lane.length > 0)
    .map((lane) => collectYahooHistory(ctx, lane, "5y", { delayMs: 150 })));
  const result: PriceCompletionResult = {
    processed: parts.reduce((s, p) => s + p.processed, 0),
    succeeded: parts.reduce((s, p) => s + p.succeeded, 0),
    adjustedRows: parts.reduce((s, p) => s + p.adjustedRows, 0),
    barRowsInserted: parts.reduce((s, p) => s + p.barRowsInserted, 0),
    corporateActions: parts.reduce((s, p) => s + p.corporateActions, 0),
    failures: parts.flatMap((p) => p.failures),
    remainingIncomplete: Math.max(
      0, candidates.length - parts.reduce((s, p) => s + p.succeeded, 0),
    ),
    symbols,
  };
  // Record attempts (prune >30d) so failures rotate to the back.
  for (const symbol of symbols) attempts[symbol] = nowMs;
  for (const [symbol, at] of Object.entries(attempts)) {
    if (at < nowMs - 30 * 86400_000) delete attempts[symbol];
  }
  await db.insert(schema.settings)
    .values({ key: PRICE_COMPLETION_ATTEMPTS_KEY, value: JSON.stringify(attempts) })
    .onConflictDoUpdate({
      target: schema.settings.key,
      set: { value: JSON.stringify(attempts) },
    }).catch(() => undefined);
  // Gap-filled bars may extend the price inventory; refresh it for the
  // picked symbols so the completeness matrix and grade inputs agree.
  if (symbols.length > 0) {
    const coverage = await db.select({
      symbol: schema.priceHistoryCanonical.symbol,
      rows: sql<number>`count(*)`,
      first: sql<string | null>`min(${schema.priceHistoryCanonical.date})`,
      last: sql<string | null>`max(${schema.priceHistoryCanonical.date})`,
    }).from(schema.priceHistoryCanonical)
      .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
      .groupBy(schema.priceHistoryCanonical.symbol)
      .catch(() => []);
    const now = new Date();
    for (const cov of coverage) {
      await db.update(schema.universeMembers).set({
        priceFirstDate: cov.first,
        priceLastDate: cov.last,
        priceRows: cov.rows,
        priceFetchedAt: now,
      }).where(eq(schema.universeMembers.symbol, cov.symbol))
        .catch(() => undefined);
    }
  }
  return result;
}

