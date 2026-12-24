// P2-2b security master (2026-12-24 design §4, after P2-2a measurement).
//
// Issues one immutable security_id per universe security (share
// classes are separate securities sharing a CIK), records the ticker
// assignment as an observation interval, and keeps link evidence with
// method/confidence. Identity basis: CIK when known (cik_exact),
// otherwise ticker+exchange (ticker_exchange) — the basis stays in
// security_links, never hidden. Ambiguity is never auto-merged:
// a changed CIK, a current-ticker mismatch, or a CUSIP name-matched
// to several symbols goes to the review counts/samples instead.
//
// 13F: the name-matched symbol becomes a candidate link only
// (method=name_match, confidence=candidate). securities.cusip and
// institutional_holdings.security_id stay null until P2-2e confirms
// pairs from an official source (SEC fails-to-deliver symbol/CUSIP
// files, verified reachable 2026-12-24). Large tables
// (price_history, company_financials) carry no security_id column;
// reads join through security_tickers (design §9-1 decision).
//
// syncSecurityMaster is idempotent and resumable: it issues only for
// members without a security_id, refreshes status/last-seen, and
// inserts missing links. It runs after every universe list refresh,
// from the operations screen, and once after this build is submitted
// (initial issuance over the stored universe).

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { loadCusipLinkStats } from "./cusip-links";

const LAST_SYNC_KEY = "security_master_last_sync";

export interface SecurityMasterSyncSummary {
  syncedAt: string;
  universeMembers: number;
  issued: number;
  alreadyIssued: number;
  securitiesTotal: number;
  statusListed: number;
  statusUnknown: number;
  withCik: number;
  withoutCik: number;
  cikConflicts: number;
  tickerMismatches: number;
  candidateCusipLinks: number;
  ambiguousCusips: number;
  unlinkedCusips: number;
  orphanPriceTickers: number;
}

async function count(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>().all<{ n: number }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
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

export async function syncSecurityMaster(
  ctx: Ctx,
): Promise<SecurityMasterSyncSummary> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const members = await db.select({
    symbol: schema.universeMembers.symbol,
    name: schema.universeMembers.name,
    cik: schema.universeMembers.cik,
    securityType: schema.universeMembers.securityType,
    exchange: schema.universeMembers.exchange,
    listed: schema.universeMembers.listed,
    firstSeenAt: schema.universeMembers.firstSeenAt,
    lastSeenAt: schema.universeMembers.lastSeenAt,
    securityId: schema.universeMembers.securityId,
  }).from(schema.universeMembers).orderBy(schema.universeMembers.symbol);

  // ---- Issue security_ids for members that do not have one yet ----
  const missing = members.filter((m) => m.securityId === null);
  const securityIdBySymbol = new Map<string, number>();
  for (const m of members) {
    if (m.securityId !== null) securityIdBySymbol.set(m.symbol, m.securityId);
  }
  let issued = 0;
  for (const chunk of chunks(missing, 200)) {
    const inserted = await db.insert(schema.securities).values(chunk.map((m) => ({
      cik: m.cik && m.cik !== "" ? m.cik : null,
      issuerName: m.name,
      securityType: m.securityType,
      status: m.listed ? "listed" : "unknown",
      firstSeenAt: m.firstSeenAt,
      lastSeenAt: m.lastSeenAt,
      createdAt: now,
    }))).returning({ id: schema.securities.securityId });
    if (inserted.length !== chunk.length) {
      throw new Error(
        `보안 ID 발급 행 수가 맞지 않습니다 (${inserted.length}/${chunk.length}). 다시 동기화해 주세요.`,
      );
    }
    const stamps: BatchItem<"sqlite">[] = [];
    chunk.forEach((m, i) => {
      const id = inserted[i]?.id;
      if (id === undefined) return;
      securityIdBySymbol.set(m.symbol, id);
      issued += 1;
      stamps.push(
        db.update(schema.universeMembers).set({ securityId: id })
          .where(eq(schema.universeMembers.symbol, m.symbol)),
      );
    });
    await runBatch(ctx, stamps);
  }

  // ---- Refresh stored securities from the current universe ----
  const stored = await db.select().from(schema.securities);
  const storedById = new Map(stored.map((s) => [s.securityId, s]));
  let cikConflicts = 0;
  const updates: BatchItem<"sqlite">[] = [];
  for (const m of members) {
    const id = securityIdBySymbol.get(m.symbol);
    if (id === undefined) continue;
    const prior = storedById.get(id);
    if (!prior) continue;
    const memberCik = m.cik && m.cik !== "" ? m.cik : null;
    if (memberCik !== null && prior.cik !== null && memberCik !== prior.cik) {
      // Identity conflict: keep the issued CIK, surface for review.
      cikConflicts += 1;
    }
    const next = {
      cik: prior.cik ?? memberCik,
      issuerName: m.name,
      securityType: m.securityType ?? prior.securityType,
      // A confirmed delisting is never overwritten by screener absence
      // or presence alone; only listed<->unknown follows the screener.
      status: prior.status === "delisted"
        ? "delisted"
        : m.listed ? "listed" : "unknown",
      lastSeenAt: m.lastSeenAt > prior.lastSeenAt ? m.lastSeenAt : prior.lastSeenAt,
    };
    if (
      next.cik !== prior.cik || next.issuerName !== prior.issuerName
      || next.securityType !== prior.securityType || next.status !== prior.status
      || next.lastSeenAt.getTime() !== prior.lastSeenAt.getTime()
    ) {
      updates.push(
        db.update(schema.securities).set(next)
          .where(eq(schema.securities.securityId, id)),
      );
    }
  }
  await runBatch(ctx, updates);

  // ---- Current ticker intervals ----
  const currentTickers = await db.select({
    id: schema.securityTickers.id,
    securityId: schema.securityTickers.securityId,
    ticker: schema.securityTickers.ticker,
    exchange: schema.securityTickers.exchange,
  }).from(schema.securityTickers)
    .where(sql`${schema.securityTickers.validTo} IS NULL`);
  const currentBySecurity = new Map(currentTickers.map((t) => [t.securityId, t]));
  let tickerMismatches = 0;
  const tickerInserts: (typeof schema.securityTickers.$inferInsert)[] = [];
  const tickerUpdates: BatchItem<"sqlite">[] = [];
  for (const m of members) {
    const id = securityIdBySymbol.get(m.symbol);
    if (id === undefined) continue;
    const current = currentBySecurity.get(id);
    if (!current) {
      tickerInserts.push({
        securityId: id,
        ticker: m.symbol,
        exchange: m.exchange,
        validFrom: m.firstSeenAt,
        validTo: null,
      });
    } else if (current.ticker !== m.symbol) {
      // Ticker changed under the same security_id, or the stamp is
      // wrong. Never auto-close the interval; review decides.
      tickerMismatches += 1;
    } else if (m.exchange !== null && current.exchange !== m.exchange) {
      tickerUpdates.push(
        db.update(schema.securityTickers).set({ exchange: m.exchange })
          .where(eq(schema.securityTickers.id, current.id)),
      );
    }
  }
  for (const chunk of chunks(tickerInserts, 200)) {
    await db.insert(schema.securityTickers).values(chunk).onConflictDoNothing();
  }
  await runBatch(ctx, tickerUpdates);

  // ---- Identity links (universe ticker + financials CIK) ----
  const linkRows: (typeof schema.securityLinks.$inferInsert)[] = [];
  for (const m of members) {
    const id = securityIdBySymbol.get(m.symbol);
    if (id === undefined) continue;
    const memberCik = m.cik && m.cik !== "" ? m.cik : null;
    linkRows.push({
      securityId: id,
      linkKind: "universe_ticker",
      linkKey: m.symbol,
      method: memberCik !== null ? "cik_exact" : "ticker_exchange",
      confidence: "confirmed",
      linkedAt: now,
      detail: memberCik !== null
        ? `CIK ${memberCik}로 정체성 확정`
        : `CIK 없음 — 티커+거래소(${m.exchange ?? "거래소 미상"})로 초기 정체성`,
    });
    if (memberCik !== null) {
      linkRows.push({
        securityId: id,
        linkKind: "financials_cik",
        linkKey: memberCik,
        method: "cik_exact",
        confidence: "confirmed",
        linkedAt: now,
        detail: "SEC 재무(company_financials)는 티커 조인, CIK는 발행사 정체성",
      });
    }
  }
  for (const chunk of chunks(linkRows, 200)) {
    await db.insert(schema.securityLinks).values(chunk).onConflictDoNothing();
  }

  // ---- 13F name-match candidates (never confirmed here) ----
  const matched = await db.all<{ cusip: string; symbol: string }>(sql.raw(
    `SELECT DISTINCT cusip, symbol FROM institutional_holdings WHERE symbol IS NOT NULL`,
  ));
  const symbolsByCusip = new Map<string, Set<string>>();
  for (const row of matched) {
    const set = symbolsByCusip.get(row.cusip) ?? new Set<string>();
    set.add(row.symbol);
    symbolsByCusip.set(row.cusip, set);
  }
  const confirmedCusips = new Set(
    (await db.all<{ link_key: string }>(sql.raw(
      `SELECT DISTINCT link_key FROM security_links
       WHERE link_kind = 'cusip_13f' AND confidence = 'confirmed'`,
    ))).map((r) => r.link_key),
  );
  let ambiguousCusips = 0;
  const candidateRows: (typeof schema.securityLinks.$inferInsert)[] = [];
  for (const [cusip, symbols] of symbolsByCusip) {
    if (confirmedCusips.has(cusip)) continue;
    if (symbols.size > 1) {
      ambiguousCusips += 1;
      continue;
    }
    const symbol = [...symbols][0];
    const id = symbol !== undefined ? securityIdBySymbol.get(symbol) : undefined;
    if (id === undefined || symbol === undefined) continue;
    candidateRows.push({
      securityId: id,
      linkKind: "cusip_13f",
      linkKey: cusip,
      method: "name_match",
      confidence: "candidate",
      linkedAt: now,
      detail: `13F 발행사명 매칭 후보 (${symbol}). 공식 CUSIP 출처 확인 전 확정 금지`,
    });
  }
  for (const chunk of chunks(candidateRows, 200)) {
    await db.insert(schema.securityLinks).values(chunk).onConflictDoNothing();
  }

  const summary: SecurityMasterSyncSummary = {
    syncedAt: now.toISOString(),
    universeMembers: members.length,
    issued,
    alreadyIssued: members.length - missing.length,
    securitiesTotal: await count(ctx, `SELECT COUNT(*) n FROM securities`),
    statusListed: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE status = 'listed'`),
    statusUnknown: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE status = 'unknown'`),
    withCik: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE cik IS NOT NULL`),
    withoutCik: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE cik IS NULL`),
    cikConflicts,
    tickerMismatches,
    candidateCusipLinks: await count(ctx,
      `SELECT COUNT(*) n FROM security_links
       WHERE link_kind = 'cusip_13f' AND confidence = 'candidate'
         AND link_key NOT IN (SELECT cusip FROM securities WHERE cusip IS NOT NULL)`),
    ambiguousCusips,
    unlinkedCusips: await count(ctx,
      `SELECT COUNT(DISTINCT cusip) n FROM institutional_holdings
       WHERE cusip NOT IN (SELECT link_key FROM security_links WHERE link_kind = 'cusip_13f')`),
    orphanPriceTickers: await count(ctx,
      `SELECT COUNT(*) n FROM (SELECT DISTINCT symbol FROM price_history /* raw-count */
       WHERE symbol NOT IN (SELECT symbol FROM universe_members))`),
  };
  await db.insert(schema.settings)
    .values({ key: LAST_SYNC_KEY, value: JSON.stringify(summary) })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: JSON.stringify(summary) } });
  return summary;
}

const syncSummarySchema = z.object({
  syncedAt: z.string(),
  universeMembers: z.number(),
  issued: z.number(),
  alreadyIssued: z.number(),
  securitiesTotal: z.number(),
  statusListed: z.number(),
  statusUnknown: z.number(),
  withCik: z.number(),
  withoutCik: z.number(),
  cikConflicts: z.number(),
  tickerMismatches: z.number(),
  candidateCusipLinks: z.number(),
  ambiguousCusips: z.number(),
  unlinkedCusips: z.number(),
  orphanPriceTickers: z.number(),
});

export function createSecurityMasterActions() {
  return {
    getSecurityMaster: defineAction({
      description:
        "Security master status (P2-2b/P2-2e): issued security_ids, CIK/CUSIP coverage, confirmed vs candidate 13F CUSIP links with FTD evidence state (processed periods, ambiguous/unobserved holdings CUSIPs, name-match disagreements), and review samples (CIK-less listed equity, orphan price tickers, ticker-change candidates, CIK conflicts). Read-only.",
      request: z.object({}),
      response: z.object({
        securitiesTotal: z.number(),
        statusListed: z.number(),
        statusUnknown: z.number(),
        statusDelisted: z.number(),
        withCik: z.number(),
        withoutCik: z.number(),
        withCusip: z.number(),
        universeMembers: z.number(),
        universeStamped: z.number(),
        universeMissing: z.number(),
        tickerIntervals: z.number(),
        currentTickers: z.number(),
        confirmedLinks: z.number(),
        candidateLinks: z.number(),
        candidateCusips: z.number(),
        unlinkedCusips: z.number(),
        holdingsRows: z.number(),
        holdingsStamped: z.number(),
        orphanPriceTickers: z.number(),
        cikConflicts: z.number(),
        tickerMismatches: z.number(),
        lastSync: syncSummarySchema.nullable(),
        cikLessSamples: z.array(z.object({
          symbol: z.string(), name: z.string(), exchange: z.string(),
        })),
        orphanSamples: z.array(z.string()),
        tickerChangeCandidates: z.array(z.object({
          cik: z.string(), listedSymbol: z.string(), unlistedSymbol: z.string(),
          securityType: z.string(),
        })),
        cusip: z.object({
          confirmedCusips: z.number(),
          candidateOnlyCusips: z.number(),
          holdingsCusips: z.number(),
          confirmedHoldingsCusips: z.number(),
          ambiguousHoldingsCusips: z.number(),
          observedNotInUniverseHoldingsCusips: z.number(),
          unobservedHoldingsCusips: z.number(),
          nameMatchDisagreements: z.number(),
          confirmedNowConflicting: z.number(),
          conflictingStamps: z.number(),
          observationPairs: z.number(),
          processedPeriods: z.number(),
          latestProcessedPeriod: z.string().nullable(),
          missingPeriods: z.array(z.string()),
          disagreementSamples: z.array(z.object({
            cusip: z.string(), nameMatchedSymbol: z.string(),
            confirmedTicker: z.string(),
          })),
          ambiguousSamples: z.array(z.object({
            cusip: z.string(), symbols: z.string(), issuerName: z.string(),
          })),
        }),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const lastSyncRow = await db.select({ value: schema.settings.value })
          .from(schema.settings).where(eq(schema.settings.key, LAST_SYNC_KEY));
        let lastSync: z.infer<typeof syncSummarySchema> | null = null;
        const rawLastSync = lastSyncRow[0]?.value;
        if (rawLastSync) {
          const parsed = syncSummarySchema.safeParse(JSON.parse(rawLastSync));
          if (parsed.success) lastSync = parsed.data;
        }
        const cikLessSamples = await db.all<{
          symbol: string; name: string; exchange: string | null;
        }>(sql.raw(
          `SELECT symbol, name, exchange FROM universe_members
           WHERE listed = 1 AND security_type IN ('common', 'adr')
             AND (cik IS NULL OR cik = '')
           ORDER BY symbol LIMIT 10`,
        ));
        const orphanSamples = await db.all<{ symbol: string }>(sql.raw(
          `SELECT DISTINCT symbol FROM price_history /* raw-count */
           WHERE symbol NOT IN (SELECT symbol FROM universe_members)
           ORDER BY symbol LIMIT 25`,
        ));
        const tickerChangeCandidates = await db.all<{
          cik: string; listed_symbol: string; unlisted_symbol: string;
          security_type: string | null;
        }>(sql.raw(
          `SELECT a.cik AS cik, a.symbol AS listed_symbol,
                  b.symbol AS unlisted_symbol, a.security_type AS security_type
           FROM universe_members a
           JOIN universe_members b
             ON b.cik = a.cik AND b.symbol <> a.symbol
            AND COALESCE(b.security_type, '') = COALESCE(a.security_type, '')
           WHERE a.listed = 1 AND b.listed = 0
             AND a.cik IS NOT NULL AND a.cik <> ''
           ORDER BY a.cik, a.symbol, b.symbol LIMIT 10`,
        ));
        const withCusip = await count(ctx,
          `SELECT COUNT(*) n FROM securities WHERE cusip IS NOT NULL`);
        // Candidate counts exclude CUSIPs already confirmed via FTD
        // (P2-2e): the name_match row stays as history, but the CUSIP
        // is no longer merely a candidate.
        const candidateCusips = await count(ctx,
          `SELECT COUNT(DISTINCT link_key) n FROM security_links
           WHERE link_kind = 'cusip_13f' AND confidence = 'candidate'
             AND link_key NOT IN (SELECT cusip FROM securities WHERE cusip IS NOT NULL)`);
        const unlinkedCusips = await count(ctx,
          `SELECT COUNT(DISTINCT cusip) n FROM institutional_holdings
           WHERE cusip NOT IN (SELECT link_key FROM security_links WHERE link_kind = 'cusip_13f')`);
        const cusipStats = await loadCusipLinkStats(ctx);
        return {
          securitiesTotal: await count(ctx, `SELECT COUNT(*) n FROM securities`),
          statusListed: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE status = 'listed'`),
          statusUnknown: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE status = 'unknown'`),
          statusDelisted: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE status = 'delisted'`),
          withCik: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE cik IS NOT NULL`),
          withoutCik: await count(ctx, `SELECT COUNT(*) n FROM securities WHERE cik IS NULL`),
          withCusip,
          universeMembers: await count(ctx, `SELECT COUNT(*) n FROM universe_members`),
          universeStamped: await count(ctx,
            `SELECT COUNT(*) n FROM universe_members WHERE security_id IS NOT NULL`),
          universeMissing: await count(ctx,
            `SELECT COUNT(*) n FROM universe_members WHERE security_id IS NULL`),
          tickerIntervals: await count(ctx, `SELECT COUNT(*) n FROM security_tickers`),
          currentTickers: await count(ctx,
            `SELECT COUNT(*) n FROM security_tickers WHERE valid_to IS NULL`),
          confirmedLinks: await count(ctx,
            `SELECT COUNT(*) n FROM security_links WHERE confidence = 'confirmed'`),
          candidateLinks: await count(ctx,
            `SELECT COUNT(*) n FROM security_links
             WHERE confidence = 'candidate'
               AND link_key NOT IN (SELECT cusip FROM securities WHERE cusip IS NOT NULL)`),
          candidateCusips,
          unlinkedCusips,
          holdingsRows: await count(ctx, `SELECT COUNT(*) n FROM institutional_holdings`),
          holdingsStamped: await count(ctx,
            `SELECT COUNT(*) n FROM institutional_holdings WHERE security_id IS NOT NULL`),
          orphanPriceTickers: await count(ctx,
            `SELECT COUNT(*) n FROM (SELECT DISTINCT symbol FROM price_history /* raw-count */
             WHERE symbol NOT IN (SELECT symbol FROM universe_members))`),
          cikConflicts: await count(ctx,
            `SELECT COUNT(*) n FROM universe_members u
             JOIN securities s ON s.security_id = u.security_id
             WHERE u.cik IS NOT NULL AND u.cik <> ''
               AND s.cik IS NOT NULL AND s.cik <> u.cik`),
          tickerMismatches: await count(ctx,
            `SELECT COUNT(*) n FROM universe_members u
             JOIN security_tickers t
               ON t.security_id = u.security_id AND t.valid_to IS NULL
             WHERE t.ticker <> u.symbol`),
          lastSync,
          cikLessSamples: cikLessSamples.map((r) => ({
            symbol: r.symbol, name: r.name, exchange: r.exchange ?? "거래소 미상",
          })),
          orphanSamples: orphanSamples.map((r) => r.symbol),
          tickerChangeCandidates: tickerChangeCandidates.map((r) => ({
            cik: r.cik,
            listedSymbol: r.listed_symbol,
            unlistedSymbol: r.unlisted_symbol,
            securityType: r.security_type ?? "종류 미상",
          })),
          cusip: cusipStats,
          notesKo: [
            "보안 ID는 내부 정체성입니다. 화면 표기는 티커를 유지하고, 복수 주식 종류는 별도 ID로 같은 CIK를 공유합니다.",
            withCusip === 0
              ? `확인된 CUSIP은 아직 0건입니다. 13F 이름 매칭 후보 ${candidateCusips.toLocaleString()}개와 미연결 ${unlinkedCusips.toLocaleString()}개는 확정 연결이 아니며, SEC FTD 공식 파일의 심볼·CUSIP 쌍 수집·확정을 실행하면 상호 최신 관측이 1:1인 쌍부터 확정됩니다.`
              : `CUSIP 확정 ${withCusip.toLocaleString()}건은 SEC FTD 공식 파일의 심볼·CUSIP 쌍 중 상호 최신 관측이 1:1로 일치한 경우만입니다. 이름 매칭 후보 ${candidateCusips.toLocaleString()}개와 모호·미관측 CUSIP는 확정 연결과 섞지 않으며, 이름 매칭 심볼이 확정 티커와 다른 ${cusipStats.nameMatchDisagreements.toLocaleString()}건은 기존 심볼을 보존한 채 검토 목록으로 남깁니다.`,
            "일봉·재무 대용량 테이블에는 보안 ID 컬럼을 넣지 않고 티커 이력 조인으로 해결합니다(P2-2a 측정 후 결정).",
            "목록에서 사라진 종목은 상장폐지로 단정하지 않고 미확인(unknown)으로 둡니다. 티커 변경 후보와 CIK 충돌은 자동 병합하지 않고 검토 목록으로 남깁니다.",
          ],
        };
      },
    }),

    syncSecurityMaster: defineAction({
      description:
        "Issues security_ids for universe members that lack one and reconciles the security master (status, ticker intervals, identity links, 13F name-match candidates). Idempotent; never auto-merges ambiguous identities.",
      request: z.object({}),
      response: syncSummarySchema,
      async handler(ctx) {
        const summary = await syncSecurityMaster(ctx);
        invalidate(ctx, "operations", "universe");
        return summary;
      },
    }),
  };
}
