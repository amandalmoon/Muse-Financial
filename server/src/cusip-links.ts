// P2-2e 13F CUSIP link confirmation (2026-12-24 design §4.3).
//
// Evidence source: SEC fails-to-deliver (FTD) official half-month
// files, which carry SYMBOL|CUSIP pairs. Verified live 2026-12-24:
// cnsfails202611b.zip (latest published; 202612a not yet published),
// ~13k pairs per file, 202605a/b return 404 (never published under
// that name). Pairs accumulate in cusip_symbol_observations; an
// observation alone never confirms anything.
//
// Confirmation rule (measured before wiring, 24-file window
// 202511a..202611b): a CUSIP confirms to a security only when the
// mutual latest observations agree 1:1 — the CUSIP's most recent
// file shows exactly one symbol S, S's most recent file shows
// exactly that CUSIP, and S matches exactly one current ticker
// interval after FTD symbol normalization (HEI.A->HEIA, ABR^D->
// ABRPRD, AAC.U->AACU). Strict 1:1 across the whole window was
// rejected by measurement: ticker/CUSIP changes accumulate with
// window length and confirmable coverage falls (6,538 at 24 files
// vs 7,231 mutual-latest). Placeholder symbols (XXXX/ZZZZ suffix,
// e.g. XOMXXXX beside XOM) are excluded from evidence. Ambiguous
// pairs stay unconfirmed as review evidence; a confirmed link is
// never auto-unlinked when later evidence conflicts — it is counted
// for review instead. The 13F name-matched symbol is preserved
// untouched even where FTD proves it wrong (preferred/class shares:
// LEN vs LEN.B, HEI.A vs HEI); disagreements are reported, and the
// candidate name_match link rows remain as method-distinguished
// history beside the cusip_exact confirmed link.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { idempotencyKeySchema, withIdempotency } from "./idempotency";

const STATE_KEY = "cusip_ftd_state";
const CANDIDATE_PERIODS = 54; // ~27 months of half-month files (widened in the operations verification bundle so older evidence can confirm still-unobserved CUSIPs)
const MISSING_AFTER_DAYS = 75; // 404 this long after period end = unpublished
const PLACEHOLDER_SYMBOL = /(X{4}|Z{4,})$/;

export function normalizeTickerForFtd(ticker: string): string {
  return ticker.toUpperCase()
    .replace(/\^([A-Z])$/, "PR$1")
    .replace(/[./-]/g, "");
}

function chunks<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

async function runBatch(ctx: Ctx, statements: BatchItem<"sqlite">[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const chunk of chunks(statements, 400)) {
    const [first, ...rest] = chunk;
    if (first) await db.batch([first, ...rest]);
  }
}

async function count(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>().all<{ n: number }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
}

// ------------------------------------------------------------ FTD state
const ftdStateSchema = z.object({
  processed: z.record(z.string(), z.number()).default({}),
  missing: z.array(z.string()).default([]),
  lastRunAt: z.string().nullable().default(null),
});
type FtdState = z.infer<typeof ftdStateSchema>;

async function readFtdState(ctx: Ctx): Promise<FtdState> {
  const rows = await ctx.db<typeof schema>().select({ value: schema.settings.value })
    .from(schema.settings).where(eq(schema.settings.key, STATE_KEY));
  const raw = rows[0]?.value;
  if (!raw) return { processed: {}, missing: [], lastRunAt: null };
  const parsed = ftdStateSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : { processed: {}, missing: [], lastRunAt: null };
}

async function writeFtdState(ctx: Ctx, state: FtdState): Promise<void> {
  await ctx.db<typeof schema>().insert(schema.settings)
    .values({ key: STATE_KEY, value: JSON.stringify(state) })
    .onConflictDoUpdate({
      target: schema.settings.key, set: { value: JSON.stringify(state) },
    });
}

/** Half-month periods, newest first: YYYYMMb, YYYYMMa, ... */
export function candidatePeriods(now = new Date(), count = CANDIDATE_PERIODS): string[] {
  const out: string[] = [];
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1;
  while (out.length < count) {
    const mm = String(month).padStart(2, "0");
    out.push(`${year}${mm}b`, `${year}${mm}a`);
    month -= 1;
    if (month === 0) { month = 12; year -= 1; }
  }
  return out.slice(0, count);
}

function periodEndMs(period: string): number {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(4, 6));
  const half = period.slice(6);
  return half === "a"
    ? Date.UTC(year, month - 1, 15)
    : Date.UTC(year, month, 0);
}

// Minimal zip reader for the single .txt entry. SEC FTD zips use
// data descriptors (flag bit 3): local headers carry zero sizes, so
// entry sizes/offsets come from the central directory (verified
// 2026-12-24 — the House PTR local-header reader in freedata.ts
// fails on these files with "unexpected end of file").
async function unzipTextEntry(buffer: ArrayBuffer, suffix: string): Promise<string | null> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  // End of central directory record: scan back from the tail.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (offset + 46 > bytes.length
      || view.getUint32(offset, true) !== 0x02014b50) return null;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(
      bytes.slice(offset + 46, offset + 46 + nameLen),
    );
    offset += 46 + nameLen + extraLen + commentLen;
    if (!name.endsWith(suffix)) continue;
    if (localOffset + 30 > bytes.length
      || view.getUint32(localOffset, true) !== 0x04034b50) return null;
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = bytes.slice(dataStart, dataStart + compressedSize);
    if (method === 0) return new TextDecoder().decode(data);
    if (method === 8) {
      const stream = new Blob([new Uint8Array(data)]).stream()
        .pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(stream).text();
    }
    return null;
  }
  return null;
}

export interface CusipEvidenceResult {
  detailKo: string;
  complete: boolean;
  filesProcessed: string[];
  pairsStored: number;
  placeholderExcluded: number;
  pendingPeriods: string[];
  missingPeriods: string[];
  remainingBackfill: number;
}

/**
 * Downloads unprocessed FTD half-month files (newest first, up to
 * maxFiles) and accumulates their symbol/CUSIP pairs as evidence.
 * A 404 for a recent period means "not published yet" and is retried
 * on later runs; a 404 long after the period ended is recorded as
 * missing (202605a/b) and not retried. Stored evidence is never
 * deleted by a failed download.
 */
export async function collectCusipEvidence(
  ctx: Ctx,
  email: string,
  opts: { maxFiles: number; deadlineMs?: number },
): Promise<CusipEvidenceResult> {
  const db = ctx.db<typeof schema>();
  const state = await readFtdState(ctx);
  const missing = new Set(state.missing);
  const now = new Date();
  const candidates = candidatePeriods(now)
    .filter((p) => !(p in state.processed) && !missing.has(p));
  const filesProcessed: string[] = [];
  const pendingPeriods: string[] = [];
  let pairsStored = 0;
  let placeholderExcluded = 0;
  let stoppedEarly = false;

  for (const period of candidates) {
    if (filesProcessed.length >= opts.maxFiles) { stoppedEarly = true; break; }
    if (opts.deadlineMs !== undefined && Date.now() > opts.deadlineMs) {
      stoppedEarly = true;
      break;
    }
    const url = `https://www.sec.gov/files/data/fails-deliver-data/cnsfails${period}.zip`;
    let buffer: ArrayBuffer | null = null;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2 && buffer === null; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: {
            "User-Agent": `FinancialMonitor/1.0 (personal research; ${email})`,
          },
        });
        if (response.status === 404) {
          if (Date.now() - periodEndMs(period) > MISSING_AFTER_DAYS * 86400_000) {
            missing.add(period);
          } else {
            pendingPeriods.push(period);
          }
          lastError = null;
          break;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffer = await response.arrayBuffer();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
      } finally {
        clearTimeout(timer);
      }
    }
    if (buffer === null) {
      if (lastError) {
        throw new Error(`SEC FTD ${period} 파일 수집 실패: ${lastError.message}`.slice(0, 200));
      }
      continue; // pending or missing, recorded above
    }
    // Entry name is cnsfails<period>.txt in most files but has no
    // extension in some (202604a); the header check below validates.
    const text = await unzipTextEntry(buffer, "");
    if (!text || !text.startsWith("SETTLEMENT DATE|CUSIP|SYMBOL")) {
      throw new Error(`SEC FTD ${period} 파일 형식 변경 또는 압축 해제 실패`);
    }
    const pairs = new Map<string, { cusip: string; symbol: string }>();
    for (const line of text.split("\n").slice(1)) {
      const parts = line.split("|");
      if (parts.length < 4) continue;
      const cusip = (parts[1] ?? "").trim();
      const symbol = (parts[2] ?? "").trim().toUpperCase();
      if (cusip.length !== 9 || !symbol) continue;
      if (PLACEHOLDER_SYMBOL.test(symbol)) { placeholderExcluded += 1; continue; }
      pairs.set(`${cusip}|${symbol}`, { cusip, symbol });
    }
    const observedAt = new Date();
    for (const chunk of chunks([...pairs.values()], 400)) {
      await db.insert(schema.cusipSymbolObservations).values(chunk.map((pair) => ({
        cusip: pair.cusip,
        symbol: pair.symbol,
        source: "sec-ftd",
        firstPeriod: period,
        lastPeriod: period,
        fileCount: 1,
        updatedAt: observedAt,
      }))).onConflictDoUpdate({
        target: [
          schema.cusipSymbolObservations.cusip,
          schema.cusipSymbolObservations.symbol,
          schema.cusipSymbolObservations.source,
        ],
        set: {
          firstPeriod: sql`min(${schema.cusipSymbolObservations.firstPeriod}, ${period})`,
          lastPeriod: sql`max(${schema.cusipSymbolObservations.lastPeriod}, ${period})`,
          fileCount: sql`${schema.cusipSymbolObservations.fileCount} + 1`,
          updatedAt: observedAt,
        },
      });
    }
    state.processed[period] = pairs.size;
    state.missing = [...missing].sort();
    state.lastRunAt = new Date().toISOString();
    await writeFtdState(ctx, state);
    filesProcessed.push(period);
    pairsStored += pairs.size;
  }

  const remainingBackfill = candidatePeriods(now).filter(
    (p) => !(p in state.processed) && !missing.has(p)
      && Date.now() - periodEndMs(p) > 20 * 86400_000,
  ).length;
  const complete = !stoppedEarly || remainingBackfill === 0;
  const detailKo = filesProcessed.length > 0
    ? `SEC FTD ${filesProcessed.join("·")} 파일 ${filesProcessed.length}개에서 심볼·CUSIP 쌍 ${pairsStored.toLocaleString()}건 관측 누적`
      + (placeholderExcluded > 0 ? ` (플레이스홀더 심볼 ${placeholderExcluded}건 제외)` : "")
      + (remainingBackfill > 0 ? ` · 미수집 과거 파일 ${remainingBackfill}개 다음 실행` : "")
    : `SEC FTD 신규 파일 없음 (발표 대기 ${pendingPeriods.join("·") || "없음"}`
      + (missing.size > 0 ? ` · 미발행 기록 ${[...missing].sort().join("·")}` : "")
      + ")";
  return {
    detailKo,
    complete,
    filesProcessed,
    pairsStored,
    placeholderExcluded,
    pendingPeriods,
    missingPeriods: [...missing].sort(),
    remainingBackfill,
  };
}

// ---------------------------------------------------------- confirmation
interface Observation {
  cusip: string;
  symbol: string;
  firstPeriod: string;
  lastPeriod: string;
  fileCount: number;
}

/** Mutual-latest classification of every observed CUSIP. */
function classifyObservations(observations: Observation[]) {
  const latestByCusip = new Map<string, { period: string; symbols: Set<string> }>();
  const latestBySymbol = new Map<string, { period: string; cusips: Set<string> }>();
  const pairByKey = new Map<string, Observation>();
  for (const obs of observations) {
    pairByKey.set(`${obs.cusip}|${obs.symbol}`, obs);
    const byCusip = latestByCusip.get(obs.cusip);
    if (!byCusip || obs.lastPeriod > byCusip.period) {
      latestByCusip.set(obs.cusip, { period: obs.lastPeriod, symbols: new Set([obs.symbol]) });
    } else if (obs.lastPeriod === byCusip.period) {
      byCusip.symbols.add(obs.symbol);
    }
    const bySymbol = latestBySymbol.get(obs.symbol);
    if (!bySymbol || obs.lastPeriod > bySymbol.period) {
      latestBySymbol.set(obs.symbol, { period: obs.lastPeriod, cusips: new Set([obs.cusip]) });
    } else if (obs.lastPeriod === bySymbol.period) {
      bySymbol.cusips.add(obs.cusip);
    }
  }
  // cusip -> FTD symbol when mutual latest observations agree 1:1.
  const mutualLatest = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [cusip, latest] of latestByCusip) {
    if (latest.symbols.size !== 1) { ambiguous.add(cusip); continue; }
    const symbol = [...latest.symbols][0] as string;
    const symbolLatest = latestBySymbol.get(symbol);
    if (!symbolLatest || symbolLatest.cusips.size !== 1
      || !symbolLatest.cusips.has(cusip)) {
      ambiguous.add(cusip);
      continue;
    }
    mutualLatest.set(cusip, symbol);
  }
  return { latestByCusip, latestBySymbol, pairByKey, mutualLatest, ambiguous };
}

export interface CusipConfirmSummary {
  newlyConfirmed: number;
  confirmedTotal: number;
  holdingsStampedTotal: number;
  holdingsNewlyStamped: number;
  ambiguousCusips: number;
  observedNotInUniverse: number;
  conflicts: number;
  confirmedNowConflicting: number;
}

/**
 * Confirms every mutual-latest 1:1 pair that matches a current
 * ticker interval: stamps securities.cusip (+source), records a
 * cusip_exact/confirmed security_link, and stamps holdings rows.
 * Existing confirmed links and name-matched symbols are preserved;
 * a pair that would overwrite a different confirmed CUSIP is a
 * review conflict, never an overwrite.
 */
export async function confirmCusipLinks(ctx: Ctx): Promise<CusipConfirmSummary> {
  const db = ctx.db<typeof schema>();
  const observations = await db.select({
    cusip: schema.cusipSymbolObservations.cusip,
    symbol: schema.cusipSymbolObservations.symbol,
    firstPeriod: schema.cusipSymbolObservations.firstPeriod,
    lastPeriod: schema.cusipSymbolObservations.lastPeriod,
    fileCount: schema.cusipSymbolObservations.fileCount,
  }).from(schema.cusipSymbolObservations);
  const { pairByKey, mutualLatest, ambiguous } = classifyObservations(observations);

  const currentTickers = await db.all<{ security_id: number; ticker: string }>(sql.raw(
    `SELECT security_id, ticker FROM security_tickers WHERE valid_to IS NULL`,
  ));
  const securityByFtdSymbol = new Map<string, { securityId: number; ticker: string }>();
  const collidingSymbols = new Set<string>();
  for (const row of currentTickers) {
    const key = normalizeTickerForFtd(row.ticker);
    if (securityByFtdSymbol.has(key)) collidingSymbols.add(key);
    else securityByFtdSymbol.set(key, { securityId: row.security_id, ticker: row.ticker });
  }
  for (const key of collidingSymbols) securityByFtdSymbol.delete(key);

  const securities = await db.select({
    securityId: schema.securities.securityId,
    cusip: schema.securities.cusip,
  }).from(schema.securities);
  const cusipBySecurity = new Map<number, string>();
  const securityByCusip = new Map<string, number>();
  for (const row of securities) {
    if (row.cusip) {
      cusipBySecurity.set(row.securityId, row.cusip);
      securityByCusip.set(row.cusip, row.securityId);
    }
  }

  const now = new Date();
  const updates: BatchItem<"sqlite">[] = [];
  const linkRows: (typeof schema.securityLinks.$inferInsert)[] = [];
  let newlyConfirmed = 0;
  let conflicts = 0;
  let observedNotInUniverse = 0;
  for (const [cusip, symbol] of mutualLatest) {
    const target = securityByFtdSymbol.get(symbol);
    if (!target) { observedNotInUniverse += 1; continue; }
    const existingForSecurity = cusipBySecurity.get(target.securityId);
    const existingForCusip = securityByCusip.get(cusip);
    if (existingForSecurity === cusip && existingForCusip === target.securityId) {
      continue; // already confirmed
    }
    if (existingForSecurity !== undefined || existingForCusip !== undefined) {
      conflicts += 1; // would overwrite a different confirmed identity
      continue;
    }
    const pair = pairByKey.get(`${cusip}|${symbol}`);
    updates.push(
      db.update(schema.securities).set({
        cusip,
        cusipSource: pair
          ? `sec-ftd ${pair.firstPeriod}~${pair.lastPeriod}`
          : "sec-ftd",
      }).where(eq(schema.securities.securityId, target.securityId)),
    );
    linkRows.push({
      securityId: target.securityId,
      linkKind: "cusip_13f",
      linkKey: cusip,
      method: "cusip_exact",
      confidence: "confirmed",
      linkedAt: now,
      detail: pair
        ? `SEC FTD 공식 파일 심볼·CUSIP 쌍 (${target.ticker}, 관측 ${pair.firstPeriod}~${pair.lastPeriod}, 파일 ${pair.fileCount}개, 상호 최신 관측 1:1)`
        : `SEC FTD 공식 파일 심볼·CUSIP 쌍 (${target.ticker})`,
    });
    cusipBySecurity.set(target.securityId, cusip);
    securityByCusip.set(cusip, target.securityId);
    newlyConfirmed += 1;
  }
  await runBatch(ctx, updates);
  for (const chunk of chunks(linkRows, 200)) {
    await db.insert(schema.securityLinks).values(chunk).onConflictDoNothing();
  }

  // Stamp holdings from confirmed identities only; rows already
  // stamped with a different security are left for review.
  const stampedBefore = await count(ctx,
    `SELECT COUNT(*) n FROM institutional_holdings WHERE security_id IS NOT NULL`);
  await db.run(sql.raw(
    `UPDATE institutional_holdings
     SET security_id = (
       SELECT s.security_id FROM securities s
       WHERE s.cusip = institutional_holdings.cusip
     )
     WHERE security_id IS NULL
       AND cusip IN (SELECT cusip FROM securities WHERE cusip IS NOT NULL)`,
  ));
  const stampedAfter = await count(ctx,
    `SELECT COUNT(*) n FROM institutional_holdings WHERE security_id IS NOT NULL`);

  // Confirmed identities whose newest evidence now disagrees stay
  // confirmed (no auto-unlink) and are counted for review.
  let confirmedNowConflicting = 0;
  const tickerBySecurity = new Map(
    currentTickers.map((row) => [row.security_id, row.ticker]),
  );
  for (const [cusip, securityId] of securityByCusip) {
    const ticker = tickerBySecurity.get(securityId);
    if (!ticker) continue;
    if (mutualLatest.get(cusip) !== normalizeTickerForFtd(ticker)) {
      confirmedNowConflicting += 1;
    }
  }

  return {
    newlyConfirmed,
    confirmedTotal: securityByCusip.size,
    holdingsStampedTotal: stampedAfter,
    holdingsNewlyStamped: stampedAfter - stampedBefore,
    ambiguousCusips: ambiguous.size,
    observedNotInUniverse,
    conflicts,
    confirmedNowConflicting,
  };
}

// ----------------------------------------------------------------- stats
export interface CusipLinkStats {
  confirmedCusips: number;
  candidateOnlyCusips: number;
  holdingsCusips: number;
  confirmedHoldingsCusips: number;
  ambiguousHoldingsCusips: number;
  observedNotInUniverseHoldingsCusips: number;
  unobservedHoldingsCusips: number;
  nameMatchDisagreements: number;
  confirmedNowConflicting: number;
  conflictingStamps: number;
  observationPairs: number;
  processedPeriods: number;
  latestProcessedPeriod: string | null;
  missingPeriods: string[];
  disagreementSamples: {
    cusip: string; nameMatchedSymbol: string; confirmedTicker: string;
  }[];
  ambiguousSamples: { cusip: string; symbols: string; issuerName: string }[];
}

export async function loadCusipLinkStats(ctx: Ctx): Promise<CusipLinkStats> {
  const db = ctx.db<typeof schema>();
  const state = await readFtdState(ctx);
  const observations = await db.select({
    cusip: schema.cusipSymbolObservations.cusip,
    symbol: schema.cusipSymbolObservations.symbol,
    firstPeriod: schema.cusipSymbolObservations.firstPeriod,
    lastPeriod: schema.cusipSymbolObservations.lastPeriod,
    fileCount: schema.cusipSymbolObservations.fileCount,
  }).from(schema.cusipSymbolObservations);
  const { latestByCusip, mutualLatest, ambiguous } = classifyObservations(observations);

  const currentTickers = await db.all<{ security_id: number; ticker: string }>(sql.raw(
    `SELECT security_id, ticker FROM security_tickers WHERE valid_to IS NULL`,
  ));
  const ftdSymbolsInUniverse = new Set(
    currentTickers.map((row) => normalizeTickerForFtd(row.ticker)),
  );
  const confirmed = new Set(
    (await db.all<{ cusip: string }>(sql.raw(
      `SELECT cusip FROM securities WHERE cusip IS NOT NULL`,
    ))).map((row) => row.cusip),
  );
  const candidateCusips = new Set(
    (await db.all<{ link_key: string }>(sql.raw(
      `SELECT DISTINCT link_key FROM security_links
       WHERE link_kind = 'cusip_13f' AND confidence = 'candidate'`,
    ))).map((row) => row.link_key),
  );
  const holdings = await db.all<{ cusip: string; issuer_name: string }>(sql.raw(
    `SELECT cusip, MIN(issuer_name) AS issuer_name
     FROM institutional_holdings GROUP BY cusip`,
  ));

  let confirmedHoldingsCusips = 0;
  let ambiguousHoldingsCusips = 0;
  let observedNotInUniverseHoldingsCusips = 0;
  let unobservedHoldingsCusips = 0;
  const ambiguousSamples: CusipLinkStats["ambiguousSamples"] = [];
  for (const row of holdings) {
    if (confirmed.has(row.cusip)) { confirmedHoldingsCusips += 1; continue; }
    if (!latestByCusip.has(row.cusip)) { unobservedHoldingsCusips += 1; continue; }
    if (ambiguous.has(row.cusip)) {
      ambiguousHoldingsCusips += 1;
      if (ambiguousSamples.length < 10) {
        const symbols = latestByCusip.get(row.cusip)?.symbols;
        ambiguousSamples.push({
          cusip: String(row.cusip),
          symbols: symbols ? [...symbols].sort().join(", ") : "",
          issuerName: row.issuer_name,
        });
      }
      continue;
    }
    const symbol = mutualLatest.get(row.cusip);
    if (symbol && !ftdSymbolsInUniverse.has(symbol)) {
      observedNotInUniverseHoldingsCusips += 1;
    }
  }

  const disagreementRows = await db.all<{
    cusip: string; symbol: string; ticker: string;
  }>(sql.raw(
    `SELECT DISTINCT h.cusip AS cusip, h.symbol AS symbol, t.ticker AS ticker
     FROM institutional_holdings h
     JOIN securities s ON s.cusip = h.cusip
     JOIN security_tickers t
       ON t.security_id = s.security_id AND t.valid_to IS NULL
     WHERE h.symbol IS NOT NULL AND h.symbol <> t.ticker
     ORDER BY h.cusip`,
  ));

  const tickerBySecurity = new Map(
    currentTickers.map((row) => [row.security_id, row.ticker]),
  );
  const confirmedRows = await db.all<{ cusip: string; security_id: number }>(sql.raw(
    `SELECT cusip, security_id FROM securities WHERE cusip IS NOT NULL`,
  ));
  let confirmedNowConflicting = 0;
  for (const row of confirmedRows) {
    const ticker = tickerBySecurity.get(row.security_id);
    if (ticker && mutualLatest.get(row.cusip) !== normalizeTickerForFtd(ticker)) {
      confirmedNowConflicting += 1;
    }
  }

  const processed = Object.keys(state.processed).sort();
  return {
    confirmedCusips: confirmed.size,
    candidateOnlyCusips: [...candidateCusips]
      .filter((cusip) => !confirmed.has(cusip)).length,
    holdingsCusips: holdings.length,
    confirmedHoldingsCusips,
    ambiguousHoldingsCusips,
    observedNotInUniverseHoldingsCusips,
    unobservedHoldingsCusips,
    nameMatchDisagreements: disagreementRows.length,
    confirmedNowConflicting,
    conflictingStamps: await count(ctx,
      `SELECT COUNT(*) n FROM institutional_holdings h
       JOIN securities s ON s.cusip = h.cusip
       WHERE h.security_id IS NOT NULL AND h.security_id <> s.security_id`),
    observationPairs: observations.length,
    processedPeriods: processed.length,
    latestProcessedPeriod: processed.at(-1) ?? null,
    missingPeriods: state.missing,
    disagreementSamples: disagreementRows.slice(0, 10).map((sample) => ({
      cusip: sample.cusip,
      nameMatchedSymbol: sample.symbol,
      confirmedTicker: sample.ticker,
    })),
    ambiguousSamples,
  };
}

// ---------------------------------------------------------------- action
const collectSummarySchema = z.object({
  filesProcessed: z.array(z.string()),
  pairsStored: z.number(),
  placeholderExcluded: z.number(),
  pendingPeriods: z.array(z.string()),
  missingPeriods: z.array(z.string()),
  remainingBackfill: z.number(),
  newlyConfirmed: z.number(),
  confirmedTotal: z.number(),
  holdingsStampedTotal: z.number(),
  holdingsNewlyStamped: z.number(),
  ambiguousCusips: z.number(),
  observedNotInUniverse: z.number(),
  conflicts: z.number(),
  confirmedNowConflicting: z.number(),
  detailKo: z.string(),
  duplicate: z.boolean().optional(),
});

export function createCusipLinkActions(deps: {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  defaultContactEmail: string;
}) {
  return {
    collectCusipLinks: defineAction({
      description:
        "Accumulates SEC fails-to-deliver (FTD) official half-month symbol/CUSIP pairs as evidence (newest unprocessed files first, up to maxFiles; 404 recent periods are pending, long-unpublished periods recorded missing) and confirms 13F CUSIP links where mutual latest observations agree 1:1 with a current ticker: stamps securities.cusip, records cusip_exact/confirmed links, and stamps institutional_holdings.security_id. Name-matched symbols and candidate links are preserved; ambiguous pairs stay unconfirmed for review. Idempotent; existing confirmed links are never auto-unlinked.",
      request: z.object({
        maxFiles: z.number().int().min(1).max(30).default(24),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: collectSummarySchema,
      async handler(ctx, args) {
        return withIdempotency(ctx, {
          action: "collectCusipLinks", key: args.idempotencyKey,
          payload: { maxFiles: args.maxFiles },
        }, async () => {
          const email = await deps.readContactEmail(ctx)
            || deps.defaultContactEmail;
          const evidence = await collectCusipEvidence(ctx, email, {
            maxFiles: args.maxFiles,
          });
          const confirm = await confirmCusipLinks(ctx);
          invalidate(ctx, "operations", "freedata");
          return {
            filesProcessed: evidence.filesProcessed,
            pairsStored: evidence.pairsStored,
            placeholderExcluded: evidence.placeholderExcluded,
            pendingPeriods: evidence.pendingPeriods,
            missingPeriods: evidence.missingPeriods,
            remainingBackfill: evidence.remainingBackfill,
            newlyConfirmed: confirm.newlyConfirmed,
            confirmedTotal: confirm.confirmedTotal,
            holdingsStampedTotal: confirm.holdingsStampedTotal,
            holdingsNewlyStamped: confirm.holdingsNewlyStamped,
            ambiguousCusips: confirm.ambiguousCusips,
            observedNotInUniverse: confirm.observedNotInUniverse,
            conflicts: confirm.conflicts,
            confirmedNowConflicting: confirm.confirmedNowConflicting,
            detailKo: `${evidence.detailKo} · CUSIP 확정 신규 ${confirm.newlyConfirmed.toLocaleString()}개 (전체 ${confirm.confirmedTotal.toLocaleString()}개), 13F 행 확정 ${confirm.holdingsStampedTotal.toLocaleString()}행 (신규 ${confirm.holdingsNewlyStamped.toLocaleString()}행). 모호한 쌍은 확정하지 않고 검토 목록에 남깁니다.`,
          };
        });
      },
    }),
  };
}
