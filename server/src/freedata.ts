// Free official data expansion (2026-12-21). Every source below was
// probed with a real call from this environment before wiring:
// - FINRA short interest biweekly file + Reg SHO daily short volume
//   (cdn.finra.org) — works, no key.
// - SEC EDGAR Form 4 (issuer submissions + ownership XML) and 13F-HR
//   information tables for 24 verified manager CIKs — works with the
//   declared contact User-Agent.
// - CFTC COT via the official Socrata API (legacy + disaggregated
//   futures-only) — works, no key.
// - CBOE VIX term structure from official index-history CSVs
//   (VIX9D/VIX/VIX3M/VIX6M/VIX1Y) — works. CBOE delayed option chains
//   are Cloudflare-blocked (403) from this environment, so no option
//   chain is claimed; the derivatives screen keeps its calculator and
//   the limit is stated in the UI.
// - EIA weekly natural-gas storage JSON (ir.eia.gov) — works. EIA
//   petroleum weekly files are Akamai-blocked (403) and the EIA API
//   needs a key, so crude/gasoline/distillate stocks ride the existing
//   FRED channel as official EIA series (WCESTUS1 etc. in the catalog).
// - NY Fed Markets API reference rates (SOFR/TGCR/BGCR/EFFR/OBFR) and
//   SOMA holdings summary — works, no key.
// - House Clerk PTR filing index ZIP + electronic PTR PDFs — works.
//   Stage 3 parses the PDF text layer (ToUnicode map) into transaction
//   rows in newest-first chunks; paper scans have no text layer and
//   are recorded no_text, never reconstructed. Senate eFD has no
//   machine-readable bulk surface here; no unofficial mirrors.
//
// Collection is gated per source (operation_job_state timestamps) so overlapping
// triggers (daily schedule + manual refresh) cannot hammer a source:
// the gate only dedupes runs within a few hours and must never block
// the next daily run, so it stays well under 24h for every source.
// Publication cadence is handled inside each collector, which checks
// cheaply for new data (a submissions index, a dated file) and stores
// nothing when there is none. Partial work (a chunked 13F fill, an
// insider queue cut by the time budget, per-item failures) returns
// complete=false and never starts the gate, so the next run resumes
// instead of waiting out a full cadence. A failed source never
// deletes stored rows; freshness is shown with stale badges against
// each source's publication cadence.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { idempotencyKeySchema, withIdempotency } from "./idempotency";
import {
  claimJobLease, ensureJobStateRow, heartbeatJob, readJobState,
  releaseJobLease,
} from "./job-lease";
import { fetchWithRetry } from "./providers";
import { MANAGERS_13F, TRACKED_13F_CIKS_SQL } from "./catalog/managers13f";
import { collectCusipEvidence, confirmCusipLinks } from "./cusip-links";
import {
  PTR_PARSER_VERSION, extractPdfText, parsePtrTransactions,
} from "./linkage";

const num = () => z.number().nullable();
const symbolSchema = z.string().trim().min(1).max(12)
  .transform((s) => s.toUpperCase());

type Db = ReturnType<Ctx["db"]>;

// complete=false means work remains that a rerun can progress
// (chunk/queue left over, per-item failures); the gate timestamp is
// only written for complete runs.
interface CollectResult {
  detailKo: string;
  complete: boolean;
}
const done = (detailKo: string): CollectResult => ({ detailKo, complete: true });
const partial = (detailKo: string): CollectResult => ({ detailKo, complete: false });

function toNum(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function daysAgo(n: number): string {
  return isoDate(new Date(Date.now() - n * 86400_000));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// P0-4: source is part of each free-data unique key, so a second
// source could one day store a parallel row for the same natural key.
// Reads dedupe by natural key (first row wins; queries order by date
// desc) so series offsets and latest/previous pairs never double.
function dedupeByKey<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const k = key(row);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

async function insertChunks<T extends Record<string, unknown>>(
  db: Db,
  table: Parameters<Db["insert"]>[0],
  rows: T[],
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400);
    if (chunk.length === 0) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db.insert(table) as any).values(chunk).onConflictDoNothing();
    inserted += chunk.length;
  }
  return inserted;
}

// ---------------------------------------------------------------- FINRA
function settlementCandidates(): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let back = 0; back < 4; back += 1) {
    const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const year = base.getUTCFullYear();
    const month = base.getUTCMonth();
    const rollback = (d: Date) => {
      const x = new Date(d);
      while (x.getUTCDay() === 0 || x.getUTCDay() === 6) {
        x.setUTCDate(x.getUTCDate() - 1);
      }
      return isoDate(x);
    };
    out.push(rollback(new Date(Date.UTC(year, month + 1, 0))));
    out.push(rollback(new Date(Date.UTC(year, month, 15))));
  }
  return [...new Set(out)].filter((d) => d <= isoDate(now)).sort().reverse();
}

async function collectShortInterest(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const stored = await db.all<{ d: string | null }>(sql`
    SELECT max(settlement_date) AS d FROM short_interest`);
  const latestStored = stored[0]?.d ?? null;
  // Oldest missing first so a gap after the latest stored date is
  // backfilled in order and never stranded behind a newer date.
  const missing = settlementCandidates()
    .filter((d) => !latestStored || d > latestStored)
    .sort();
  const candidates = missing.slice(0, 4);
  const remaining = missing.length - candidates.length;
  if (candidates.length === 0) {
    return done(`공매도 잔고 최신 결제일 ${latestStored} 이미 저장됨`);
  }
  let total = 0;
  const got: string[] = [];
  for (const date of candidates) {
    const compact = date.replace(/-/g, "");
    let text: string;
    try {
      const res = await fetchWithRetry(
        `https://cdn.finra.org/equity/otcmarket/biweekly/shrt${compact}.csv`,
        { timeoutMs: 30000, retries: 0 },
      );
      text = res.text;
    } catch {
      continue; // not published yet (S3 403) — try the older candidate
    }
    const lines = text.split("\n");
    const unquote = (x: string) => x.trim().replace(/^"|"$/g, "");
    const header = (lines[0] ?? "").split("|").map(unquote);
    const idx = (name: string) => header.indexOf(name);
    const iSym = idx("symbolCode"), iName = idx("issueName");
    const iEx = idx("issuerServicesGroupExchangeCode"), iCls = idx("marketClassCode");
    const iCur = idx("currentShortPositionQuantity"), iPrev = idx("previousShortPositionQuantity");
    const iAdv = idx("averageDailyVolumeQuantity"), iDtc = idx("daysToCoverQuantity");
    const iChg = idx("changePercent");
    if (iSym < 0 || iCur < 0) throw new Error("FINRA 공매도 잔고 파일 형식 변경");
    const now = new Date();
    const rows = [];
    for (const line of lines.slice(1)) {
      if (!line.trim()) continue;
      const p = line.split("|").map(unquote);
      const symbol = (p[iSym] ?? "").trim().toUpperCase();
      const current = toNum(p[iCur]);
      if (!symbol || current === null) continue;
      rows.push({
        symbol, settlementDate: date,
        issueName: p[iName]?.trim() || null,
        exchangeCode: p[iEx]?.trim() || null,
        marketClass: p[iCls]?.trim() || null,
        currentShort: current,
        previousShort: toNum(p[iPrev]),
        avgDailyVolume: toNum(p[iAdv]),
        daysToCover: toNum(p[iDtc]),
        changePct: toNum(p[iChg]),
        source: "finra-short-interest", fetchedAt: now,
      });
    }
    total += await insertChunks(db, schema.shortInterest, rows);
    got.push(`${date} ${rows.length}종목`);
  }
  if (got.length === 0) {
    // Settlement file not published yet is waiting, not partial work:
    // the short gate rechecks on the next daily run.
    return done(`공매도 잔고 신규 결제일 파일 미발표 (저장 최신 ${latestStored ?? "없음"})`);
  }
  const detail = `공매도 잔고 ${got.join(" · ")} 저장`
    + (remaining > 0 ? ` · 미수집 결제일 ${remaining}건 다음 실행` : "");
  return remaining > 0 ? partial(detail) : done(detail);
}

async function collectShortVolume(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const stored = await db.all<{ d: string | null }>(sql`
    SELECT max(date) AS d FROM short_volume_daily`);
  const latestStored = stored[0]?.d ?? null;
  // Every missing date after the latest stored one (bounded lookback),
  // oldest first: storing only the newest file would strand the
  // trading days in between behind it forever.
  const missing: string[] = [];
  for (let back = 10; back >= 0; back -= 1) {
    const date = daysAgo(back);
    if (!latestStored || date > latestStored) missing.push(date);
  }
  const batch = missing.slice(0, 6);
  const remaining = missing.length - batch.length;
  const now = new Date();
  const got: string[] = [];
  for (const date of batch) {
    const compact = date.replace(/-/g, "");
    let text: string;
    try {
      const res = await fetchWithRetry(
        `https://cdn.finra.org/equity/regsho/daily/CNMSshvol${compact}.txt`,
        { timeoutMs: 30000, retries: 0 },
      );
      if (!res.text.startsWith("Date|Symbol")) continue;
      text = res.text;
    } catch {
      continue; // weekend/holiday or not published yet
    }
    const rows = [];
    for (const line of text.split("\n").slice(1)) {
      if (!line.trim()) continue;
      const p = line.split("|");
      const symbol = (p[1] ?? "").trim().toUpperCase();
      const shortVolume = toNum(p[2]);
      const totalVolume = toNum(p[4]);
      if (!symbol || shortVolume === null || totalVolume === null) continue;
      rows.push({
        symbol, date, shortVolume,
        shortExemptVolume: toNum(p[3]), totalVolume,
        shortRatioPct: totalVolume > 0 ? (shortVolume / totalVolume) * 100 : null,
        source: "finra-regsho-daily", fetchedAt: now,
      });
    }
    const n = await insertChunks(db, schema.shortVolumeDaily, rows);
    got.push(`${date} ${n}종목`);
  }
  await db.run(sql`DELETE FROM short_volume_daily WHERE date < ${daysAgo(120)}`);
  if (got.length === 0) {
    return done(`일별 공매도 거래량 신규 파일 없음 (저장 최신 ${latestStored ?? "없음"})`);
  }
  const detail = `일별 공매도 거래량 ${got.join(" · ")} 저장 (120일 보관)`
    + (remaining > 0 ? ` · 미수집 ${remaining}일 다음 실행` : "");
  return remaining > 0 ? partial(detail) : done(detail);
}

// ------------------------------------------------------------------ SEC
function secHeaders(email: string): Record<string, string> {
  return { "User-Agent": `FinancialMonitor/1.0 (personal research; ${email})` };
}
function xmlTag(xml: string, tag: string): string | null {
  // Namespace-agnostic: some filers prefix tags (ns1:infoTable).
  const m = xml.match(new RegExp(`<(?:\\w+:)?${tag}>([\\s\\S]*?)</(?:\\w+:)?${tag}>`));
  return m?.[1]?.trim() || null;
}
// Form 4 code elements wrap the code in <value>…</value> (sometimes
// with a footnote sibling); extract and validate against the allowed
// set so raw XML never lands in a code column again.
function xmlValueCode(xml: string, tag: string, allowed: string[]): string | null {
  const inner = xmlTag(xml, tag);
  if (!inner) return null;
  const value = inner.match(/<(?:\w+:)?value>([\s\S]*?)<\/(?:\w+:)?value>/)?.[1]?.trim()
    ?? inner.trim();
  return allowed.includes(value) ? value : null;
}
function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<(?:\\w+:)?${tag}>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(m[1] ?? "");
  return out;
}
function decodeXml(s: string | null): string | null {
  if (!s) return null;
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim() || null;
}

interface SubmissionsRecent {
  form: string[]; filingDate: string[]; accessionNumber: string[];
  primaryDocument: string[]; reportDate: string[];
}
async function fetchSubmissions(
  cik: string, email: string,
): Promise<{ name: string; recent: SubmissionsRecent }> {
  const padded = cik.replace(/^0+/, "").padStart(10, "0");
  const res = await fetchWithRetry(
    `https://data.sec.gov/submissions/CIK${padded}.json`,
    { headers: secHeaders(email), timeoutMs: 30000 },
  );
  const data = JSON.parse(res.text) as {
    name?: string;
    filings?: { recent?: Partial<SubmissionsRecent> };
  };
  const r = data.filings?.recent ?? {};
  return {
    name: data.name ?? "",
    recent: {
      form: r.form ?? [], filingDate: r.filingDate ?? [],
      accessionNumber: r.accessionNumber ?? [],
      primaryDocument: r.primaryDocument ?? [], reportDate: r.reportDate ?? [],
    },
  };
}

async function collectInsiderForSymbol(
  ctx: Ctx, symbol: string, email: string,
): Promise<{
  stored: number; filings: number; lastFiledDate: string | null;
  status: "ok" | "no_cik";
}> {
  const db = ctx.db<typeof schema>();
  const member = await db.select({
    cik: schema.universeMembers.cik, name: schema.universeMembers.name,
  }).from(schema.universeMembers)
    .where(eq(schema.universeMembers.symbol, symbol)).limit(1);
  let cik = member[0]?.cik ?? null;
  if (!cik) {
    const comp = await db.select({ cik: schema.companies.cik })
      .from(schema.companies).where(eq(schema.companies.ticker, symbol)).limit(1);
    cik = comp[0]?.cik ?? null;
  }
  if (!cik) return { stored: 0, filings: 0, lastFiledDate: null, status: "no_cik" };
  const cikInt = String(Number(cik));
  const { recent } = await fetchSubmissions(cik, email);
  const cutoff = daysAgo(200);
  const filings: { accession: string; filed: string; doc: string }[] = [];
  for (let i = 0; i < recent.form.length && filings.length < 8; i += 1) {
    const form = recent.form[i] ?? "";
    const filed = recent.filingDate[i] ?? "";
    if ((form === "4" || form === "4/A") && filed >= cutoff) {
      filings.push({
        accession: recent.accessionNumber[i] ?? "",
        filed,
        doc: (recent.primaryDocument[i] ?? "").split("/").pop() ?? "",
      });
    }
  }
  const now = new Date();
  let stored = 0;
  for (const f of filings) {
    if (!f.accession || !f.doc.endsWith(".xml")) continue;
    const accCompact = f.accession.replace(/-/g, "");
    const url = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accCompact}/${f.doc}`;
    let xml: string;
    try {
      const res = await fetchWithRetry(url, {
        headers: secHeaders(email), timeoutMs: 30000, retries: 1,
      });
      xml = res.text;
    } catch {
      continue;
    }
    const issuerName = decodeXml(xmlTag(xml, "issuerName"));
    // The submissions feed of a 10% owner (e.g. Berkshire) also carries
    // Form 4s for OTHER issuers; the XML's trading symbol is the truth.
    const issuerSymbol = (xmlTag(xml, "issuerTradingSymbol") ?? "")
      .trim().toUpperCase().replace("/", ".");
    if (!issuerSymbol) continue;
    const ownerName = decodeXml(xmlTag(xml, "rptOwnerName")) ?? "미상";
    const isDirector = xmlTag(xml, "isDirector") === "true";
    const isOfficer = xmlTag(xml, "isOfficer") === "true";
    const isTen = xmlTag(xml, "isTenPercentOwner") === "true";
    const title = decodeXml(xmlTag(xml, "officerTitle"));
    const relationship = [
      isDirector ? "이사" : null,
      isOfficer ? "임원" : null,
      isTen ? "10% 주주" : null,
    ].filter(Boolean).join("·") || "기타";
    const rows: Record<string, unknown>[] = [];
    const blocks = xmlBlocks(xml, "nonDerivativeTransaction");
    blocks.forEach((block, bi) => {
      const date = xmlTag(block, "transactionDate")?.match(/\d{4}-\d{2}-\d{2}/)?.[0]
        ?? xmlTag(block, "periodOfReport");
      const code = xmlTag(block, "transactionCode");
      if (!date || !code) return;
      // Value extraction is scoped to its own element: a missing
      // <value> (footnote-only price) must stay null, never bleed
      // into the next element's value.
      const scopedValue = (tag: string): number | null => {
        const inner = xmlTag(block, tag);
        if (!inner) return null;
        return toNum(inner.match(/<(?:\w+:)?value>([\d.]+)<\/(?:\w+:)?value>/)?.[1] ?? inner);
      };
      const shares = scopedValue("transactionShares");
      const price = scopedValue("transactionPricePerShare");
      const ownedAfter = scopedValue("sharesOwnedFollowingTransaction");
      rows.push({
        dedupeKey: `${f.accession}|${ownerName}|${bi}|${date}|${code}|${shares ?? ""}`,
        accessionNumber: f.accession,
        symbol: issuerSymbol, issuerCik: xmlTag(xml, "issuerCik") ?? cikInt, issuerName,
        ownerName, ownerTitle: title, relationship,
        transactionDate: date, filedDate: f.filed, code,
        // Form 4 wraps these in <value>…</value>; storing the raw
        // inner XML polluted 293 rows (found by the P1-2 audit).
        acquiredDisposed: xmlValueCode(block, "transactionAcquiredDisposedCode", ["A", "D"]),
        shares, price,
        valueUsd: shares !== null && price !== null ? shares * price : null,
        sharesOwnedAfter: ownedAfter,
        directIndirect: xmlValueCode(block, "directOrIndirectOwnership", ["D", "I"]),
        securityTitle: decodeXml(
          xmlTag(block, "securityTitle")
            ?.match(/<(?:\w+:)?value>([\s\S]*?)<\/(?:\w+:)?value>/)?.[1] ?? null,
        ),
        sourceUrl: url, fetchedAt: now,
      });
    });
    // Replace-by-accession so parser fixes and 4/A amendments correct
    // previously stored rows instead of being deduped away.
    await db.run(sql`DELETE FROM insider_transactions
      WHERE accession_number = ${f.accession}`);
    stored += await insertChunks(db, schema.insiderTransactions, rows);
    await sleep(120);
  }
  return {
    stored, filings: filings.length,
    lastFiledDate: filings[0]?.filed ?? null, status: "ok",
  };
}

export async function collectInsider(
  ctx: Ctx, email: string, explicitSymbols: string[], deadlineMs: number,
): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const explicit = explicitSymbols.length > 0;
  let symbols = explicitSymbols;
  if (!explicit) {
    // Stage 3: watchlist first, then a core/extended rotation ordered
    // by last-checked state. A symbol with no Form 4 in the window is
    // recorded as checked, so absence is distinguishable from
    // never-collected and the queue cannot stall on quiet names.
    const watch = await db.select().from(schema.watchlist);
    const rotation = await db.all<{ symbol: string }>(sql`
      SELECT u.symbol AS symbol
      FROM universe_members u
      LEFT JOIN insider_collection_state s ON s.symbol = u.symbol
      WHERE u.listed = 1 AND u.security_type IN ('common', 'adr')
        AND COALESCE(u.grade, u.provisional_grade) IN ('core', 'extended')
      ORDER BY
        CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
          THEN 0 ELSE 1 END,
        COALESCE(s.last_checked_at, 0) ASC,
        u.market_cap DESC
      LIMIT 60`);
    symbols = [...new Set([
      ...watch.map((w) => w.ticker.toUpperCase()),
      ...rotation.map((t) => t.symbol),
    ])];
  }
  const gradeRows = await db.all<{ symbol: string; grade: string }>(sql`
    SELECT symbol, COALESCE(grade, provisional_grade, 'unclassified') AS grade
    FROM universe_members`);
  const gradeBy = new Map(gradeRows.map((r) => [r.symbol, r.grade]));
  let stored = 0;
  let filings = 0;
  let doneSymbols = 0;
  const failures: string[] = [];
  const queue = symbols.slice(0, 60);
  const overCap = Math.max(0, symbols.length - queue.length);
  const recordState = async (
    symbol: string,
    status: "ok" | "no_cik" | "failed",
    result: { stored: number; filings: number; lastFiledDate: string | null },
    error: string | null,
  ) => {
    const now = new Date();
    await db.insert(schema.insiderCollectionState).values({
      symbol,
      grade: gradeBy.get(symbol) ?? null,
      lastCheckedAt: now,
      lastFiledDate: result.lastFiledDate,
      filingsSeen: result.filings,
      rowsStored: result.stored,
      status,
      error,
    }).onConflictDoUpdate({
      target: schema.insiderCollectionState.symbol,
      set: {
        grade: gradeBy.get(symbol) ?? null,
        lastCheckedAt: now,
        lastFiledDate: result.lastFiledDate,
        filingsSeen: result.filings,
        rowsStored: result.stored,
        status,
        error,
      },
    });
  };
  const worker = async () => {
    for (;;) {
      if (queue.length === 0 || Date.now() > deadlineMs) return;
      const symbol = queue.shift();
      if (!symbol) return;
      try {
        const r = await collectInsiderForSymbol(ctx, symbol, email);
        stored += r.stored;
        filings += r.filings;
        doneSymbols += 1;
        await recordState(symbol, r.status, r, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${symbol}: ${message}`.slice(0, 120));
        await recordState(symbol, "failed",
          { stored: 0, filings: 0, lastFiledDate: null },
          message.slice(0, 240)).catch(() => undefined);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const left = queue.length + overCap;
  const coverage = await db.all<{
    core_total: number; core_checked: number; extended_checked: number;
  }>(sql`
    SELECT
      sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
        THEN 1 ELSE 0 END) AS core_total,
      sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
        AND s.last_checked_at >= ${Date.now() - 21 * 86400_000}
        THEN 1 ELSE 0 END) AS core_checked,
      sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'extended'
        AND s.last_checked_at >= ${Date.now() - 21 * 86400_000}
        THEN 1 ELSE 0 END) AS extended_checked
    FROM universe_members u
    LEFT JOIN insider_collection_state s ON s.symbol = u.symbol
    WHERE u.listed = 1 AND u.security_type IN ('common', 'adr')`);
  const coreTotal = Number(coverage[0]?.core_total ?? 0);
  const coreChecked = Number(coverage[0]?.core_checked ?? 0);
  const extendedChecked = Number(coverage[0]?.extended_checked ?? 0);
  const rotationLeft = explicit ? 0 : Math.max(0, coreTotal - coreChecked);
  const detail = `내부자 Form 4 ${doneSymbols}/${Math.min(symbols.length, 60)}종목 · 공시 ${filings}건 · 거래 행 ${stored}건 저장`
    + ` · 핵심급 21일 내 확인 ${coreChecked}/${coreTotal}종목 · 확장급 확인 ${extendedChecked}종목`
    + (left ? ` · 시간 예산으로 ${left}종목 다음 실행` : "")
    + (rotationLeft ? ` · 핵심급 순환 잔여 ${rotationLeft}종목` : "")
    + (failures.length ? ` · 실패 ${failures.length}종목 (${failures[0]})` : "")
    + " (비파생 거래만, 파생상품 거래 제외)";
  return left > 0 || failures.length > 0 || rotationLeft > 0
    ? partial(detail) : done(detail);
}

function normalizeIssuerName(name: string): string {
  return name.toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .replace(/\b(INC|CORP|CORPORATION|CO|COMPANY|LTD|LLC|PLC|LP|THE|CLASS|CL|NEW|HLDGS|HOLDINGS|GROUP|SA|NV|AG)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Latest quarter whose 13F filing deadline (45 days after quarter
// end) has passed; a manager whose newest stored HR period is older
// than this is flagged instead of silently looking current.
function expected13FPeriod(now = new Date()): string {
  const cutoff = isoDate(new Date(now.getTime() - 45 * 86400_000));
  const y = Number(cutoff.slice(0, 4));
  const ends = [
    `${y - 1}-12-31`, `${y}-03-31`, `${y}-06-30`,
    `${y}-09-30`, `${y}-12-31`,
  ].filter((d) => d <= cutoff);
  return ends.at(-1) ?? `${y - 1}-09-30`;
}

export async function collect13F(
  ctx: Ctx, email: string, deadlineMs: number,
): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  // Symbol matching by normalized issuer name; only unambiguous names.
  const members = await db.all<{ symbol: string; name: string }>(sql`
    SELECT symbol, name FROM universe_members WHERE listed = 1`);
  const byName = new Map<string, string | null>();
  for (const m of members) {
    const key = normalizeIssuerName(m.name);
    if (!key) continue;
    byName.set(key, byName.has(key) ? null : m.symbol);
  }
  const storedAccessions = new Set(
    (await db.all<{ a: string }>(sql`
      SELECT DISTINCT accession_number AS a FROM institutional_holdings`))
      .map((r) => r.a),
  );
  // P2-2e: confirmed CUSIP identities stamp new holdings rows at
  // ingest; name-match candidates never stamp.
  const confirmedCusipSecurity = new Map(
    (await db.all<{ cusip: string; security_id: number }>(sql`
      SELECT cusip, security_id FROM securities WHERE cusip IS NOT NULL`))
      .map((r) => [r.cusip, r.security_id] as const),
  );
  const expected = expected13FPeriod();
  // Stage 3: every manager is checked each run for its latest two
  // distinct 13F-HR periods. Latest-period downloads go first; the
  // previous quarter is backfilled in the remaining time budget so
  // quarter history accumulates instead of starting at one quarter.
  // Amendments: submissions are newest-first, so the first filing
  // seen per period is the current version of that period.
  type Filing = { accession: string; filed: string; period: string };
  type Task = {
    manager: (typeof MANAGERS_13F)[number];
    managerName: string;
    filing: Filing;
    rank: number;
  };
  const checkQueue = [...MANAGERS_13F];
  const tasks: Task[] = [];
  let current = 0;
  let storedRows = 0;
  const notes: string[] = [];
  const warnings: string[] = [];
  const failures: string[] = [];
  const checkManager = async (
    manager: (typeof MANAGERS_13F)[number],
  ): Promise<void> => {
    const { name, recent } = await fetchSubmissions(manager.cik, email);
    const byPeriod = new Map<string, Filing>();
    let noticePeriod: string | null = null;
    for (let i = 0; i < recent.form.length; i += 1) {
      if (recent.form[i] === "13F-NT" && !noticePeriod) {
        noticePeriod = recent.reportDate[i] ?? null;
      }
      if (recent.form[i] === "13F-HR" || recent.form[i] === "13F-HR/A") {
        const period = recent.reportDate[i] ?? "";
        // First filing per period is its current version (an
        // amendment filed later supersedes the original). Periods
        // are then ranked by period, not filing order: FMR filed
        // amendments for 2022-2025 quarters in Nov 2026, and filing
        // order would have mistaken 2025Q1 for the previous quarter.
        if (!period || byPeriod.has(period)) continue;
        byPeriod.set(period, {
          accession: recent.accessionNumber[i] ?? "",
          filed: recent.filingDate[i] ?? "",
          period,
        });
      }
    }
    const filings = [...byPeriod.values()]
      .sort((a, b) => b.period.localeCompare(a.period)).slice(0, 2);
    const latest = filings[0];
    if (!latest || !latest.accession) {
      warnings.push(`${manager.labelKo} 13F-HR 없음`
        + (noticePeriod ? ` (13F-NT ${noticePeriod}, 타 매니저 보고)` : ""));
      return;
    }
    if (latest.period < expected) {
      warnings.push(
        `${manager.labelKo} 최신 공시 ${latest.period} — 기대 분기 ${expected}보다 오래됨`
        + (noticePeriod && noticePeriod > latest.period
          ? ` (최신 분기는 13F-NT 타 매니저 보고 ${noticePeriod})` : ""),
      );
    } else {
      current += 1;
    }
    filings.forEach((filing, rank) => {
      if (filing.accession && !storedAccessions.has(filing.accession)) {
        tasks.push({ manager, managerName: name, filing, rank });
      }
    });
  };
  const checkWorker = async () => {
    for (;;) {
      if (checkQueue.length === 0 || Date.now() > deadlineMs) return;
      const manager = checkQueue.shift();
      if (!manager) return;
      try {
        await checkManager(manager);
      } catch (error) {
        failures.push(
          `${manager.labelKo} 확인 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 120),
        );
      }
    }
  };
  await Promise.all([checkWorker(), checkWorker(), checkWorker(), checkWorker()]);
  tasks.sort((a, b) => a.rank - b.rank
    || a.manager.labelKo.localeCompare(b.manager.labelKo));
  const downloadQueue = [...tasks];
  const downloadTask = async (task: Task): Promise<void> => {
    const { manager, filing } = task;
    const accCompact = filing.accession.replace(/-/g, "");
    const indexUrl = `https://www.sec.gov/Archives/edgar/data/${manager.cik}/${accCompact}/index.json`;
    const indexRes = await fetchWithRetry(indexUrl, {
      headers: secHeaders(email), timeoutMs: 30000,
    });
    const index = JSON.parse(indexRes.text) as {
      directory?: { item?: { name: string; size?: string }[] };
    };
    const items = index.directory?.item ?? [];
    const infoFile = items
      .filter((i) => i.name.endsWith(".xml") && i.name !== "primary_doc.xml")
      .sort((a, b) => Number(b.size ?? 0) - Number(a.size ?? 0))[0];
    if (!infoFile) {
      failures.push(`${manager.labelKo} 정보표 파일 없음 (${filing.period})`);
      return;
    }
    const infoUrl = `https://www.sec.gov/Archives/edgar/data/${manager.cik}/${accCompact}/${infoFile.name}`;
    const infoRes = await fetchWithRetry(infoUrl, {
      headers: secHeaders(email), timeoutMs: 60000,
    });
    const now = new Date();
    const rows: Record<string, unknown>[] = [];
    const entries = xmlBlocks(infoRes.text, "infoTable");
    entries.forEach((entry, ei) => {
      const issuerName = decodeXml(xmlTag(entry, "nameOfIssuer"));
      const cusip = xmlTag(entry, "cusip");
      if (!issuerName || !cusip) return;
      const shares = toNum(entry.match(/<(?:\w+:)?sshPrnamt>([\d.]+)<\/(?:\w+:)?sshPrnamt>/)?.[1]);
      const value = toNum(xmlTag(entry, "value"));
      const matched = byName.get(normalizeIssuerName(issuerName)) ?? null;
      rows.push({
        dedupeKey: `${filing.accession}|${cusip}|${ei}`,
        managerCik: manager.cik,
        managerName: task.managerName || manager.labelKo,
        reportPeriod: filing.period,
        filedDate: filing.filed,
        accessionNumber: filing.accession,
        cusip, issuerName,
        titleOfClass: decodeXml(xmlTag(entry, "titleOfClass")),
        symbol: matched,
        shares, valueUsd: value,
        putCall: xmlTag(entry, "putCall"),
        sourceUrl: infoUrl, fetchedAt: now,
        securityId: confirmedCusipSecurity.get(cusip) ?? null,
      });
    });
    if (rows.length === 0) {
      failures.push(`${manager.labelKo} 정보표 행 0건 (${filing.period})`);
      return;
    }
    // An amendment for an already-stored period supersedes the
    // earlier filing; replace that period's rows only.
    await db.run(sql`
      DELETE FROM institutional_holdings
      WHERE manager_cik = ${manager.cik}
        AND report_period = ${filing.period}
        AND accession_number <> ${filing.accession}`);
    storedRows += await insertChunks(db, schema.institutionalHoldings, rows);
    storedAccessions.add(filing.accession);
    notes.push(`${manager.labelKo} ${filing.period}${task.rank > 0 ? " (직전 분기 소급)" : ""} ${rows.length}건`);
  };
  const downloadWorker = async () => {
    for (;;) {
      if (downloadQueue.length === 0 || Date.now() > deadlineMs) return;
      const task = downloadQueue.shift();
      if (!task) return;
      try {
        await downloadTask(task);
      } catch (error) {
        failures.push(
          `${task.manager.labelKo} ${task.filing.period} 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 120),
        );
      }
    }
  };
  await Promise.all([
    downloadWorker(), downloadWorker(), downloadWorker(), downloadWorker(),
  ]);
  const history = await db.all<{
    periods: number; managers_with_history: number;
    rows_total: number; rows_confirmed: number;
  }>(sql`
    SELECT
      (SELECT count(DISTINCT report_period) FROM institutional_holdings) AS periods,
      (SELECT count(*) FROM (
        SELECT manager_cik FROM institutional_holdings
        WHERE manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})
        GROUP BY manager_cik HAVING count(DISTINCT report_period) >= 2
      )) AS managers_with_history,
      count(*) AS rows_total,
      sum(CASE WHEN security_id IS NOT NULL THEN 1 ELSE 0 END) AS rows_confirmed
    FROM institutional_holdings
    WHERE manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})`);
  const left = checkQueue.length + downloadQueue.length;
  const detail = `13F 최신 분기(${expected}) 보유 ${current}/${MANAGERS_13F.length}곳`
    + ` · 저장 분기 ${Number(history[0]?.periods ?? 0)}개 · 2개 분기 이상 보유 매니저 ${Number(history[0]?.managers_with_history ?? 0)}곳`
    + ` · 확정 연결 행 ${Number(history[0]?.rows_confirmed ?? 0).toLocaleString()}/${Number(history[0]?.rows_total ?? 0).toLocaleString()}`
    + (notes.length ? ` · 신규 저장 ${notes.join(" · ")} · 행 ${storedRows}건` : " · 신규 공시 없음")
    + (left ? ` · 시간 예산으로 ${left}건 다음 실행` : "")
    + (failures.length ? ` · 실패 ${failures.join(" · ")}` : "")
    + (warnings.length ? ` · 주의 ${warnings.join(" · ")}` : "")
    + " (심볼은 회사명 정규화 매칭, 보안 ID는 SEC FTD 확정 CUSIP만)";
  return left > 0 || failures.length > 0 ? partial(detail) : done(detail);
}

// ----------------------------------------------------------------- CFTC
const COT_MARKETS: { code: string; labelKo: string }[] = [
  { code: "13874A", labelKo: "S&P 500 E-mini" },
  { code: "209742", labelKo: "나스닥100 미니" },
  { code: "043602", labelKo: "미국채 10년" },
  { code: "042601", labelKo: "미국채 2년" },
  { code: "043607", labelKo: "울트라 미국채 10년" },
  { code: "098662", labelKo: "달러인덱스" },
  { code: "099741", labelKo: "유로 FX" },
  { code: "097741", labelKo: "엔화" },
  { code: "133741", labelKo: "비트코인 (CME)" },
  { code: "1170E1", labelKo: "VIX 선물" },
  { code: "067651", labelKo: "WTI 원유" },
  { code: "023651", labelKo: "천연가스" },
  { code: "088691", labelKo: "금" },
  { code: "084691", labelKo: "은" },
  { code: "085692", labelKo: "구리" },
  { code: "002602", labelKo: "옥수수" },
  { code: "001602", labelKo: "밀 (SRW)" },
  { code: "005602", labelKo: "대두" },
];

async function collectCot(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const codes = COT_MARKETS.map((m) => `'${m.code}'`).join(",");
  const since = daysAgo(370);
  const query = (dataset: string) => {
    const params = new URLSearchParams({
      $where: `report_date_as_yyyy_mm_dd >= '${since}' AND cftc_contract_market_code in(${codes})`,
      $limit: "5000",
      $order: "report_date_as_yyyy_mm_dd DESC",
    });
    return `https://publicreporting.cftc.gov/resource/${dataset}.json?${params.toString()}`;
  };
  type CotRow = Record<string, string | undefined>;
  const legacy = JSON.parse(
    (await fetchWithRetry(query("6dca-aqww"), { timeoutMs: 45000 })).text,
  ) as CotRow[];
  let disagg: CotRow[] = [];
  let disaggFailed = false;
  try {
    disagg = JSON.parse(
      (await fetchWithRetry(query("72hh-3qpy"), { timeoutMs: 45000 })).text,
    ) as CotRow[];
  } catch {
    disagg = []; // managed-money split is an enhancement, not a blocker
    disaggFailed = true;
  }
  const disaggBy = new Map<string, CotRow>();
  for (const r of disagg) {
    disaggBy.set(
      `${(r.report_date_as_yyyy_mm_dd ?? "").slice(0, 10)}|${r.cftc_contract_market_code}`,
      r,
    );
  }
  const labelBy = new Map(COT_MARKETS.map((m) => [m.code, m.labelKo]));
  const now = new Date();
  const rows = [];
  for (const r of legacy) {
    const date = (r.report_date_as_yyyy_mm_dd ?? "").slice(0, 10);
    const code = r.cftc_contract_market_code ?? "";
    if (!date || !labelBy.has(code)) continue;
    const d = disaggBy.get(`${date}|${code}`);
    rows.push({
      reportDate: date, marketCode: code,
      marketName: r.market_and_exchange_names ?? code,
      labelKo: labelBy.get(code) ?? code,
      openInterest: toNum(r.open_interest_all),
      noncommLong: toNum(r.noncomm_positions_long_all),
      noncommShort: toNum(r.noncomm_positions_short_all),
      commLong: toNum(r.comm_positions_long_all),
      commShort: toNum(r.comm_positions_short_all),
      managedMoneyLong: toNum(d?.m_money_positions_long_all),
      managedMoneyShort: toNum(d?.m_money_positions_short_all),
      prodMercLong: toNum(d?.prod_merc_positions_long),
      prodMercShort: toNum(d?.prod_merc_positions_short),
      source: "cftc-cot-legacy+disagg", fetchedAt: now,
    });
  }
  const n = await insertChunks(db, schema.cotPositions, rows);
  const latest = rows.map((r) => r.reportDate).sort().at(-1) ?? "없음";
  const detail = `CFTC COT ${n}행 저장 (최신 보고일 ${latest}, 주간·화요일 기준 금요일 발표)`
    + (disaggFailed ? " · 운용사 포지션(분해 보고) 조회 실패, 다음 실행에서 재시도" : "");
  return rows.length === 0 || disaggFailed ? partial(detail) : done(detail);
}

// ----------------------------------------------------------------- CBOE
const VIX_TENORS = ["VIX9D", "VIX", "VIX3M", "VIX6M", "VIX1Y"] as const;
async function collectVixTerm(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const cutoff = daysAgo(3 * 365);
  const now = new Date();
  let total = 0;
  const notes: string[] = [];
  for (const tenor of VIX_TENORS) {
    const res = await fetchWithRetry(
      `https://cdn.cboe.com/api/global/us_indices/daily_prices/${tenor}_History.csv`,
      { timeoutMs: 30000 },
    );
    const rows = [];
    for (const line of res.text.split("\n").slice(1)) {
      const p = line.trim().split(",");
      if (p.length < 5) continue;
      const [mm = "", dd = "", yyyy = ""] = (p[0] ?? "").split("/");
      const date = `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
      const close = toNum(p[4]);
      if (date < cutoff || close === null) continue;
      rows.push({
        date, tenor, close,
        source: "cboe-index-history", fetchedAt: now,
      });
    }
    total += await insertChunks(db, schema.vixTermStructure, rows);
    notes.push(`${tenor} ${rows.length}일`);
  }
  const detail = `VIX 기간구조 ${notes.join(" · ")} 저장 (CBOE 공식 지수 이력)`;
  return total === 0 ? partial(detail) : done(detail);
}

// ------------------------------------------------------------------ EIA
async function collectEiaNg(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const res = await fetchWithRetry("https://ir.eia.gov/ngs/wngsr.json", {
    timeoutMs: 30000,
  });
  const data = JSON.parse(res.text.replace(/^﻿/, "")) as {
    current_week?: string;
    series?: {
      series_id?: string; name?: string; units?: string;
      data?: [string, number][];
      calculated?: Record<string, unknown>;
    }[];
  };
  const labelKo = (name: string): string => {
    if (name.includes("total")) return "천연가스 저장량 (미국 전체)";
    if (name.includes("east")) return "천연가스 저장량 (동부)";
    if (name.includes("midwest")) return "천연가스 저장량 (중서부)";
    if (name.includes("mountain")) return "천연가스 저장량 (산악)";
    if (name.includes("pacific")) return "천연가스 저장량 (태평양)";
    if (name.includes("south central salt")) return "천연가스 저장량 (남중부 소금동굴)";
    if (name.includes("south central nonsalt")) return "천연가스 저장량 (남중부 비소금)";
    if (name.includes("south central")) return "천연가스 저장량 (남중부 전체)";
    return `천연가스 저장량 (${name})`;
  };
  const now = new Date();
  const rows = [];
  for (const s of data.series ?? []) {
    const name = s.name ?? "";
    if (!name || !s.data) continue;
    const calc = s.calculated ?? {};
    for (const [date, value] of s.data) {
      const isCurrent = date === data.current_week;
      rows.push({
        seriesId: s.series_id ?? name,
        labelKo: labelKo(name),
        date, value: Number(value),
        unit: s.units ?? "billion cubic feet",
        netChange: isCurrent ? toNum(calc.net_change) : null,
        fiveYearAvg: isCurrent ? toNum(calc["5yr-avg"]) : null,
        pctVsYearAgo: isCurrent ? toNum(calc["pct-change_yrago"]) : null,
        pctVsFiveYearAvg: isCurrent ? toNum(calc["pct-chg_5yr-avg"]) : null,
        source: "eia-wngsr", fetchedAt: now,
      });
    }
  }
  if (data.current_week) {
    await db.run(sql`DELETE FROM energy_inventories WHERE date = ${data.current_week}`);
  }
  const n = await insertChunks(db, schema.energyInventories, rows);
  const detail = `EIA 천연가스 저장량 ${n}행 저장 (기준주 ${data.current_week ?? "미상"}, 주간)`;
  return rows.length === 0 ? partial(detail) : done(detail);
}

// --------------------------------------------------------------- NY Fed
async function collectNyFed(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const rateRows = [];
  const endpoints: [string, string][] = [
    ["secured", "sofr"], ["secured", "tgcr"], ["secured", "bgcr"],
    ["unsecured", "effr"], ["unsecured", "obfr"],
  ];
  for (const [kind, name] of endpoints) {
    const res = await fetchWithRetry(
      `https://markets.newyorkfed.org/api/rates/${kind}/${name}/last/90.json`,
      { timeoutMs: 30000 },
    );
    const data = JSON.parse(res.text) as {
      refRates?: {
        effectiveDate: string; type: string; percentRate: number;
        percentPercentile1?: number; percentPercentile25?: number;
        percentPercentile75?: number; percentPercentile99?: number;
        volumeInBillions?: number; targetRateFrom?: number; targetRateTo?: number;
      }[];
    };
    for (const r of data.refRates ?? []) {
      rateRows.push({
        rateType: r.type, date: r.effectiveDate,
        percentRate: r.percentRate,
        percentile1: r.percentPercentile1 ?? null,
        percentile25: r.percentPercentile25 ?? null,
        percentile75: r.percentPercentile75 ?? null,
        percentile99: r.percentPercentile99 ?? null,
        volumeBillions: r.volumeInBillions ?? null,
        targetFrom: r.targetRateFrom ?? null,
        targetTo: r.targetRateTo ?? null,
        source: "nyfed-markets-api", fetchedAt: now,
      });
    }
  }
  const rateCount = await insertChunks(db, schema.nyfedRates, rateRows);
  const somaRes = await fetchWithRetry(
    "https://markets.newyorkfed.org/api/soma/summary.json",
    { timeoutMs: 45000 },
  );
  const soma = JSON.parse(somaRes.text) as {
    soma?: { summary?: Record<string, string>[] };
  };
  const summary = (soma.soma?.summary ?? []).slice(-104);
  const somaRows = summary.map((s) => ({
    asOfDate: s.asOfDate ?? "",
    totalUsd: toNum(s.total), billsUsd: toNum(s.bills),
    notesBondsUsd: toNum(s.notesbonds), tipsUsd: toNum(s.tips),
    mbsUsd: toNum(s.mbs), agenciesUsd: toNum(s.agencies),
    source: "nyfed-soma-summary", fetchedAt: now,
  })).filter((r) => r.asOfDate);
  const somaCount = await insertChunks(db, schema.somaHoldings, somaRows);
  const detail = `뉴욕연준 기준금리 ${rateCount}행 · SOMA 보유 ${somaCount}주 저장`;
  return rateRows.length === 0 ? partial(detail) : done(detail);
}

// ------------------------------------------------------- House PTR index
async function unzipTextEntry(buffer: ArrayBuffer, suffix: string): Promise<string | null> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(
      bytes.slice(offset + 30, offset + 30 + nameLen),
    );
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = bytes.slice(dataStart, dataStart + compressedSize);
    if (name.endsWith(suffix)) {
      if (method === 0) return new TextDecoder().decode(data);
      if (method === 8) {
        const stream = new Blob([new Uint8Array(data)]).stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        return await new Response(stream).text();
      }
      return null;
    }
    offset = dataStart + compressedSize;
  }
  return null;
}

export async function collectCongressPtr(
  ctx: Ctx, deadlineMs: number = Date.now() + 45_000,
): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const year = new Date().getUTCFullYear();
  const now = new Date();
  let total = 0;
  const notes: string[] = [];
  for (const y of [year, year - 1]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let buffer: ArrayBuffer;
    try {
      const response = await fetch(
        `https://disclosures-clerk.house.gov/public_disc/financial-pdfs/${y}FD.zip`,
        {
          signal: controller.signal,
          headers: { "User-Agent": "FinancialMonitor/1.0 (personal research)" },
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      buffer = await response.arrayBuffer();
    } finally {
      clearTimeout(timer);
    }
    const text = await unzipTextEntry(buffer, ".txt");
    if (!text) throw new Error("하원 공시 인덱스 압축 해제 실패");
    const rows = [];
    for (const line of text.split("\n").slice(1)) {
      const parts = line.split("\t");
      if (parts.length < 9) continue;
      const [prefix, last, first, , filingType, stateDst, filingYear, filingDate, docId] = parts;
      if ((filingType ?? "").trim() !== "P") continue;
      const id = (docId ?? "").trim();
      if (!id) continue;
      const [mm = "", dd = "", yyyy = ""] = (filingDate ?? "").trim().split("/");
      rows.push({
        docId: id, chamber: "house",
        memberName: `${(prefix ?? "").trim()} ${(first ?? "").trim()} ${(last ?? "").trim()}`.trim(),
        stateDistrict: (stateDst ?? "").trim() || null,
        filingDate: yyyy
          ? `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`
          : null,
        filingYear: toNum(filingYear),
        pdfUrl: `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${y}/${id}.pdf`,
        source: "house-clerk-disclosures", fetchedAt: now,
      });
    }
    total += await insertChunks(db, schema.congressPtrFilings, rows);
    notes.push(`${y}년 PTR ${rows.length}건`);
  }
  // Stage 3: parse transaction detail from the official PDF text
  // layer, newest filings first, in a time-bounded chunk. Paper
  // scans (no text layer) are recorded no_text; parse failures keep
  // their reason and are retried after newer filings. Amounts stay
  // disclosed ranges — no midpoint is ever computed.
  const queue = await db.all<{ doc_id: string; pdf_url: string }>(sql`
    SELECT f.doc_id AS doc_id, f.pdf_url AS pdf_url
    FROM congress_ptr_filings f
    LEFT JOIN congress_ptr_parse_state s ON s.doc_id = f.doc_id
    WHERE s.doc_id IS NULL OR s.parser_version < ${PTR_PARSER_VERSION}
      OR s.status = 'failed'
    ORDER BY f.filing_date DESC, COALESCE(s.attempted_at, 0) ASC
    LIMIT 80`);
  let parsed = 0;
  let noText = 0;
  let failed = 0;
  let transactions = 0;
  let processed = 0;
  for (const item of queue) {
    if (processed >= 60 || Date.now() > deadlineMs) break;
    processed += 1;
    const attemptedAt = new Date();
    let status: "parsed" | "no_text" | "failed" = "failed";
    let error: string | null = null;
    let rows: Record<string, unknown>[] = [];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      let buffer: ArrayBuffer;
      try {
        const response = await fetch(item.pdf_url, {
          signal: controller.signal,
          headers: { "User-Agent": "FinancialMonitor/1.0 (personal research)" },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffer = await response.arrayBuffer();
      } finally {
        clearTimeout(timer);
      }
      const text = await extractPdfText(buffer);
      if (text.trim().length < 50) {
        status = "no_text";
      } else {
        const found = parsePtrTransactions(text);
        if (found.length === 0) {
          throw new Error("텍스트 레이어는 있으나 거래 행을 찾지 못함");
        }
        status = "parsed";
        rows = found.map((row, rowIndex) => ({
          docId: item.doc_id,
          rowIndex,
          ownerCode: row.ownerCode,
          assetName: row.assetName,
          ticker: row.ticker,
          assetType: row.assetType,
          transactionType: row.transactionType,
          transactionDate: row.transactionDate,
          notificationDate: row.notificationDate,
          amountMin: row.amountMin,
          amountMax: row.amountMax,
          amountLabel: row.amountLabel,
          filingStatus: row.filingStatus,
          subholdingOf: row.subholdingOf,
          description: row.description,
          sourceUrl: item.pdf_url,
          parsedAt: attemptedAt,
        }));
      }
    } catch (e) {
      status = "failed";
      error = (e instanceof Error ? e.message : String(e)).slice(0, 240);
    }
    await db.delete(schema.congressPtrTransactions)
      .where(eq(schema.congressPtrTransactions.docId, item.doc_id));
    if (rows.length > 0) {
      transactions += await insertChunks(
        db, schema.congressPtrTransactions, rows,
      );
    }
    await db.insert(schema.congressPtrParseState).values({
      docId: item.doc_id,
      status,
      transactions: rows.length,
      attemptedAt,
      parserVersion: PTR_PARSER_VERSION,
      error,
    }).onConflictDoUpdate({
      target: schema.congressPtrParseState.docId,
      set: {
        status, transactions: rows.length, attemptedAt,
        parserVersion: PTR_PARSER_VERSION, error,
      },
    });
    if (status === "parsed") parsed += 1;
    else if (status === "no_text") noText += 1;
    else failed += 1;
  }
  const remainingRows = await db.all<{ n: number }>(sql`
    SELECT count(*) AS n
    FROM congress_ptr_filings f
    LEFT JOIN congress_ptr_parse_state s ON s.doc_id = f.doc_id
    WHERE s.doc_id IS NULL OR s.parser_version < ${PTR_PARSER_VERSION}
      OR s.status = 'failed'`);
  const remaining = Number(remainingRows[0]?.n ?? 0);
  const detail = `하원 의원 PTR 공시 인덱스 ${notes.join(" · ")} 저장`
    + ` · 거래 상세 파싱 ${processed}건 (성공 ${parsed} · 텍스트 없음 ${noText} · 실패 ${failed}) · 거래 행 ${transactions}건`
    + (remaining > 0 ? ` · 파싱 잔여 ${remaining}건 다음 실행` : "")
    + " (금액은 공시 구간 그대로, 상원은 기계 판독 표면 없음)";
  void total;
  return remaining > 0 || failed > 0 ? partial(detail) : done(detail);
}

// --------------------------------------------------------------- actions
// Gate = overlap dedupe window only, identical for every source and
// far below the daily schedule interval, so a manual evening run can
// never block the next morning's scheduled run and a weekly/quarterly
// source is still checked daily for its (staggered) release. The old
// 20h/6d gates did both: a bootstrap run starved the next daily run,
// and chunked 13F fills waited 6 days between 2-manager chunks.
const GATE_MS = 6 * 3600_000;
const SOURCE_GATES: Record<string, number> = {
  nyfed: GATE_MS,
  "eia-ng": GATE_MS,
  "vix-term": GATE_MS,
  cot: GATE_MS,
  congress: GATE_MS,
  "short-volume": GATE_MS,
  "short-interest": GATE_MS,
  "13f": GATE_MS,
  insider: GATE_MS,
  "cusip-ftd": GATE_MS,
};
export const FREE_DATA_SOURCES = Object.keys(SOURCE_GATES);
export const FREE_DATA_SOURCE_LABELS: Record<string, string> = {
  "short-interest": "공매도 잔고 (FINRA)",
  "short-volume": "일별 공매도 거래량 (FINRA Reg SHO)",
  insider: "내부자 거래 (SEC Form 4)",
  "13f": "기관 보유 (SEC 13F)",
  "cusip-ftd": "CUSIP 확정 증거 (SEC FTD)",
  cot: "선물 포지션 (CFTC COT)",
  "vix-term": "VIX 기간구조 (CBOE)",
  "eia-ng": "천연가스 재고 (EIA)",
  nyfed: "뉴욕연준 금리·SOMA",
  congress: "하원 PTR 공시·거래 상세",
};
// Per-source gate state lives only in operation_job_state
// ("freedata:<source>".last_success_at) so operations monitoring
// sees it next to the other jobs (P0-3). The settings mirror from
// the transition step was removed in the operations verification
// bundle: reads never fall back to settings, writes delete any
// legacy mirror row for the source.
async function readGateLastMs(ctx: Ctx, source: string): Promise<number> {
  const row = await readJobState(ctx, `freedata:${source}`);
  return row?.lastSuccessAt ? row.lastSuccessAt.getTime() : 0;
}
async function writeGateLast(ctx: Ctx, source: string): Promise<void> {
  const now = new Date();
  await ensureJobStateRow(ctx, `freedata:${source}`);
  const db = ctx.db<typeof schema>();
  await db.update(schema.operationJobState)
    .set({ lastSuccessAt: now, heartbeatAt: now, updatedAt: now })
    .where(eq(schema.operationJobState.jobKey, `freedata:${source}`));
  await db.delete(schema.settings)
    .where(eq(schema.settings.key, `freedata:last:${source}`));
}
const FREE_DATA_LEASE_TTL_MS = 15 * 60_000;

export function createFreeDataActions(deps: {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  defaultContactEmail: string;
}) {
  const actions = {
    collectFreeData: defineAction({
      description:
        "Collects free official data: FINRA short interest (biweekly, days to cover) and daily Reg SHO short volume, SEC Form 4 insider transactions (watchlist + core/extended rotation with checked-state recording, or explicit symbols) and 13F holdings for 24 verified managers (incl. the five Vanguard subsidiary filers) (every manager checked each run for the latest two quarters; latest downloads first, previous quarter backfilled in the remaining budget), CFTC COT positions for 18 key futures markets (legacy + disaggregated managed money), CBOE VIX term structure (9D/1M/3M/6M/1Y index history), EIA weekly natural-gas storage, NY Fed SOFR/TGCR/BGCR/EFFR/OBFR and SOMA holdings, the House PTR filing index plus transaction detail parsed from the official PDF text layer in newest-first chunks (paper scans recorded as no_text, amounts kept as disclosed ranges), and SEC fails-to-deliver symbol/CUSIP pairs that confirm 13F CUSIP links (mutual latest 1:1 only; ambiguous pairs stay unconfirmed). A 6-hour per-source gate only dedupes overlapping triggers (force=true or an explicit only/symbols request bypasses it); partial work never starts the gate, so the next run resumes it. Failures are isolated per source and never delete stored rows. CBOE option chains (Cloudflare-blocked) and EIA petroleum files (Akamai-blocked, API key required; crude stocks ride FRED EIA series) are not collected and are stated as limits; Senate PTR has no machine-readable bulk surface and is not collected.",
      request: z.object({
        force: z.boolean().default(false),
        only: z.array(z.enum([
          "short-interest", "short-volume", "insider", "13f", "cot",
          "vix-term", "eia-ng", "nyfed", "congress", "cusip-ftd",
        ])).max(10).default([]),
        symbols: z.array(symbolSchema).max(60).default([]),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        steps: z.array(z.object({
          source: z.string(), ok: z.boolean(),
          skipped: z.boolean(), complete: z.boolean(), detailKo: z.string(),
        })),
        runId: z.number(),
        noteKo: z.string(),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
      return withIdempotency(ctx, {
        action: "collectFreeData", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        const db = ctx.db<typeof schema>();
        const email = await deps.readContactEmail(ctx);
        const wanted = args.only.length > 0 ? args.only : FREE_DATA_SOURCES;
        // Lease (P0-3): one free-data collection at a time; a
        // duplicate trigger is recorded as blocked instead of
        // overlapping collectors against the same sources.
        const leaseOwner = await claimJobLease(ctx, "free-data", FREE_DATA_LEASE_TTL_MS);
        if (!leaseOwner) {
          const blocked = await db.insert(schema.operationRuns).values({
            jobKey: "free-data", trigger: args.force ? "manual" : "scheduled",
            status: "blocked", startedAt: new Date(), finishedAt: new Date(),
            summary: "이미 실행 중인 무료 데이터 수집이 있어 중복 실행을 건너뜀 (리스 보유 중)",
            agentTasks: 0,
          }).returning({ id: schema.operationRuns.id });
          return {
            steps: wanted.map((source) => ({
              source, ok: true, skipped: true, complete: false,
              detailKo: "이미 실행 중인 수집이 있어 건너뜀 (리스 보유 중)",
            })),
            runId: blocked[0]?.id ?? 0,
            noteKo: "같은 수집이 이미 실행 중이라 중복 실행을 건너뛰었습니다. 실행 중인 수집이 끝나면 다음 실행에서 이어서 수집합니다.",
          };
        }
        const insertedRun = await db.insert(schema.operationRuns).values({
          jobKey: "free-data", trigger: args.force ? "manual" : "scheduled",
          status: "running", startedAt: new Date(),
          summary: "무료 공식 데이터 수집 (FINRA·SEC·CFTC·CBOE·EIA·NY연준·하원)",
          agentTasks: 0,
        }).returning({ id: schema.operationRuns.id });
        const runId = insertedRun[0]?.id ?? 0;
        const explicit = args.only.length > 0 || args.symbols.length > 0;
        // A full run shares a 100s budget across sources; an explicit
        // subset request (e.g. filling 13F managers) gets up to 8
        // minutes so one call can finish the job.
        const budgetMs = explicit ? 480_000 : 100_000;
        const startedAt = Date.now();
        const deadlineFor = (source: string): number => {
          const runDeadline = startedAt + budgetMs;
          if (explicit) return runDeadline;
          // In a full run no single queued collector may eat the
          // whole budget; leftovers return complete=false and resume
          // on the next run instead of starving the other sources.
          const cap = source === "13f" ? 60_000 : 45_000;
          return Math.min(runDeadline, Date.now() + cap);
        };
        const steps: {
          source: string; ok: boolean; skipped: boolean;
          complete: boolean; detailKo: string;
        }[] = [];
        const runners: Record<string, () => Promise<CollectResult>> = {
          "short-interest": () => collectShortInterest(ctx),
          "short-volume": () => collectShortVolume(ctx),
          insider: () => collectInsider(ctx, email, args.symbols, deadlineFor("insider")),
          "13f": () => collect13F(ctx, email, deadlineFor("13f")),
          cot: () => collectCot(ctx),
          "vix-term": () => collectVixTerm(ctx),
          "eia-ng": () => collectEiaNg(ctx),
          nyfed: () => collectNyFed(ctx),
          congress: () => collectCongressPtr(ctx, deadlineFor("congress")),
          // P2-2e: two FTD files per run accumulate evidence and
          // re-run confirmation; partial backfill never starts the
          // gate, so the next daily run continues it.
          "cusip-ftd": async () => {
            const evidence = await collectCusipEvidence(ctx, email, {
              maxFiles: 2, deadlineMs: deadlineFor("cusip-ftd"),
            });
            const confirm = await confirmCusipLinks(ctx);
            return {
              detailKo: `${evidence.detailKo} · CUSIP 확정 전체 ${confirm.confirmedTotal.toLocaleString()}개 (신규 ${confirm.newlyConfirmed.toLocaleString()}개), 13F 행 확정 ${confirm.holdingsStampedTotal.toLocaleString()}행`,
              complete: evidence.complete,
            };
          },
        };
        // Oldest-run source first so a time-budget cutoff can never
        // starve the same source every run.
        const lastBySource = new Map<string, number>();
        for (const source of wanted) {
          lastBySource.set(source, await readGateLastMs(ctx, source));
        }
        const ordered = [...wanted].sort(
          (a, b) => (lastBySource.get(a) ?? 0) - (lastBySource.get(b) ?? 0),
        );
        for (const source of ordered) {
          if (Date.now() - startedAt > budgetMs) {
            steps.push({
              source, ok: true, skipped: true, complete: false,
              detailKo: `실행 시간 예산(${Math.round(budgetMs / 1000)}초) 도달 — 다음 실행에서 이어서 수집`,
            });
            continue;
          }
          const gateMs = SOURCE_GATES[source] ?? GATE_MS;
          const lastMs = await readGateLastMs(ctx, source);
          if (!args.force && !explicit && Date.now() - lastMs < gateMs) {
            steps.push({
              source, ok: true, skipped: true, complete: true,
              detailKo: `최근 수집됨 — 중복 방지 게이트 (마지막 ${lastMs ? new Date(lastMs).toISOString() : "없음"}, ${Math.round(gateMs / 3600_000)}시간)`,
            });
            continue;
          }
          // Ownership re-check before each source writes data: if
          // this execution's lease expired and another took over,
          // stop instead of writing over the new owner's collection.
          const leaseRow = await readJobState(ctx, "free-data");
          if (leaseRow?.leaseOwner !== leaseOwner) {
            steps.push({
              source, ok: false, skipped: true, complete: false,
              detailKo: "리스가 만료돼 다른 실행이 이어받아 이 실행은 중단 (데이터 쓰기 없음)",
            });
            continue;
          }
          await heartbeatJob(ctx, "free-data", leaseOwner, FREE_DATA_LEASE_TTL_MS);
          try {
            const result = await (runners[source] as () => Promise<CollectResult>)();
            // Only a complete run starts the gate; partial work
            // (chunk left over, per-item failures) is retried by the
            // next run instead of waiting out the gate.
            if (result.complete) {
              await writeGateLast(ctx, source);
            }
            steps.push({
              source, ok: true, skipped: false, complete: result.complete,
              detailKo: result.detailKo
                + (result.complete ? "" : " · 부분 수집 — 게이트 미적용, 다음 실행에서 이어서 수집"),
            });
          } catch (error) {
            steps.push({
              source, ok: false, skipped: false, complete: false,
              detailKo: (error instanceof Error ? error.message : String(error)).slice(0, 240),
            });
          }
        }
        const failed = steps.filter((s) => !s.ok);
        const ran = steps.filter((s) => !s.skipped);
        const partialSteps = ran.filter((s) => s.ok && !s.complete);
        await db.update(schema.operationRuns).set({
          status: ran.length > 0 && failed.length === ran.length ? "failed" : "succeeded",
          finishedAt: new Date(),
          summary: `무료 공식 데이터 ${ran.length - failed.length}/${ran.length}개 소스 성공`
            + (partialSteps.length ? ` · 부분 수집: ${partialSteps.map((s) => s.source).join(", ")}` : "")
            + (failed.length ? ` · 실패: ${failed.map((s) => s.source).join(", ")}` : ""),
          error: failed.length
            ? failed.map((s) => `${s.source}: ${s.detailKo}`).join(" | ").slice(0, 500)
            : null,
          detailJson: JSON.stringify(steps).slice(0, 8000),
        }).where(and(
          eq(schema.operationRuns.id, runId),
          eq(schema.operationRuns.status, "running"),
        ));
        if (ran.length > 0 && failed.length < ran.length) {
          // Only the lease owner moves last-success; a superseded
          // execution leaves the new owner's state untouched.
          await db.update(schema.operationJobState)
            .set({ lastSuccessAt: new Date(), updatedAt: new Date() })
            .where(and(
              eq(schema.operationJobState.jobKey, "free-data"),
              eq(schema.operationJobState.leaseOwner, leaseOwner),
            ));
        }
        await releaseJobLease(ctx, "free-data", leaseOwner);
        invalidate(ctx, "freedata", "operations", "dashboard");
        return {
          steps, runId,
          noteKo: "게이트는 6시간 중복 방지용이라 일간 스케줄을 막지 않고, 부분 수집은 게이트를 시작하지 않아 다음 실행에서 이어서 수집합니다. 실패한 소스는 기존 저장본을 유지합니다.",
        };
      });
    },
    }),

    getFreeDataOverview: defineAction({
      description:
        "Stored free-official-data overview: per-source coverage and latest as-of date, VIX term-structure curve (latest + 1w/1m ago), NY Fed SOFR/EFFR/TGCR/BGCR/OBFR latest with volume and SOMA holdings, EIA natural-gas storage vs 5-year average, CFTC COT latest net positions for 18 markets with week change, top days-to-cover and top daily short-ratio names, recent insider purchases/sales, 13F manager coverage with stored-quarter history and confirmed-link row share, recent House PTR filings plus parsed PTR transactions with parse-state counts, insider core-grade checked coverage, and the verified limits (CBOE option chain blocked, EIA petroleum via FRED, Senate PTR not machine-readable). Reads stored rows only.",
      request: z.object({}),
      response: z.object({
        sources: z.array(z.object({
          source: z.string(), labelKo: z.string(), rows: z.number(),
          latestAsOf: z.string().nullable(), cadenceKo: z.string(),
          budgetMinutes: z.number(), sourceLabelKo: z.string(),
        })),
        vixCurve: z.array(z.object({
          tenor: z.string(), labelKo: z.string(), date: z.string().nullable(),
          close: num(), weekAgo: num(), monthAgo: num(),
        })),
        nyfed: z.array(z.object({
          rateType: z.string(), date: z.string(), percentRate: z.number(),
          volumeBillions: num(), prevRate: num(),
        })),
        soma: z.object({
          asOfDate: z.string(), totalUsd: num(), billsUsd: num(),
          notesBondsUsd: num(), mbsUsd: num(), change4wUsd: num(),
        }).nullable(),
        energy: z.array(z.object({
          seriesId: z.string(), labelKo: z.string(), date: z.string(),
          value: z.number(), unit: z.string(), netChange: num(),
          pctVsYearAgo: num(), pctVsFiveYearAvg: num(),
        })),
        cot: z.array(z.object({
          marketCode: z.string(), labelKo: z.string(), reportDate: z.string(),
          openInterest: num(), noncommNet: num(), noncommNetChange: num(),
          managedMoneyNet: num(), netPctOfOi: num(),
        })),
        topDaysToCover: z.array(z.object({
          symbol: z.string(), settlementDate: z.string(),
          daysToCover: num(), currentShort: z.number(), changePct: num(),
        })),
        topShortRatio: z.array(z.object({
          symbol: z.string(), date: z.string(), shortRatioPct: num(),
          totalVolume: z.number(),
        })),
        insiderRecent: z.array(z.object({
          symbol: z.string(), ownerName: z.string(), relationship: z.string().nullable(),
          ownerTitle: z.string().nullable(), transactionDate: z.string(),
          code: z.string(), shares: num(), price: num(), valueUsd: num(),
          sourceUrl: z.string(),
        })),
        managers13f: z.array(z.object({
          managerCik: z.string(), managerName: z.string(),
          reportPeriod: z.string(), filedDate: z.string().nullable(),
          holdings: z.number(), totalValueUsd: num(),
          stalePeriod: z.boolean(), periodsStored: z.number(),
        })),
        expected13fPeriod: z.string(),
        holdings13fSummary: z.object({
          rows: z.number(), confirmedRows: z.number(),
          confirmedPct: num(), periods: z.number(),
          managersWithHistory: z.number(),
        }),
        insiderCoverage: z.object({
          coreTotal: z.number(), coreChecked21d: z.number(),
          extendedChecked21d: z.number(), symbolsWithRecords: z.number(),
        }),
        congressRecent: z.array(z.object({
          memberName: z.string(), stateDistrict: z.string().nullable(),
          filingDate: z.string().nullable(), pdfUrl: z.string(),
        })),
        congressTransactions: z.array(z.object({
          memberName: z.string(), ownerCode: z.string().nullable(),
          assetName: z.string(), ticker: z.string().nullable(),
          assetType: z.string().nullable(), transactionType: z.string(),
          transactionDate: z.string().nullable(),
          notificationDate: z.string().nullable(),
          amountLabel: z.string().nullable(),
          filingDate: z.string().nullable(), sourceUrl: z.string(),
        })),
        congressParseSummary: z.object({
          filings: z.number(), parsed: z.number(), noText: z.number(),
          failed: z.number(), pending: z.number(), transactions: z.number(),
        }),
        limitsKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const coverage = async (
          source: string, labelKo: string, table: string, dateCol: string,
          cadenceKo: string, budgetMinutes: number, sourceLabelKo: string,
        ) => {
          const rows = await db.all<{ n: number; d: string | null }>(
            sql.raw(`SELECT count(*) AS n, max(${dateCol}) AS d FROM ${table}`),
          );
          return {
            source, labelKo, rows: Number(rows[0]?.n ?? 0),
            latestAsOf: rows[0]?.d ?? null, cadenceKo, budgetMinutes, sourceLabelKo,
          };
        };
        const sources = await Promise.all([
          coverage("short-interest", "공매도 잔고 (FINRA)", "short_interest", "settlement_date", "월 2회 결제일 · 일간 확인", 21 * 24 * 60, "FINRA 공식 파일"),
          coverage("short-volume", "일별 공매도 거래량 (FINRA)", "short_volume_daily", "date", "거래일 매일", 4 * 24 * 60, "FINRA Reg SHO"),
          coverage("insider", "내부자 거래 Form 4 (SEC)", "insider_transactions", "transaction_date", "일간 (관심+핵심·확장급 순환)", 4 * 24 * 60, "SEC EDGAR"),
          coverage("13f", "기관 보유 13F (SEC)", "institutional_holdings", "report_period", "분기 공시 · 일간 확인 (매니저 24곳)", 120 * 24 * 60, "SEC EDGAR"),
          coverage("cot", "선물 포지션 COT (CFTC)", "cot_positions", "report_date", "주간 발표 · 일간 확인", 10 * 24 * 60, "CFTC 공식 API"),
          coverage("vix-term", "VIX 기간구조 (CBOE)", "vix_term_structure", "date", "거래일 매일", 4 * 24 * 60, "CBOE 지수 이력"),
          coverage("eia-ng", "천연가스 재고 (EIA)", "energy_inventories", "date", "주간 발표 · 일간 확인", 10 * 24 * 60, "EIA WNGSR"),
          coverage("nyfed", "SOFR·기준금리 (뉴욕연준)", "nyfed_rates", "date", "영업일 매일", 4 * 24 * 60, "NY Fed Markets API"),
          // Latest as-of caps at today: a filing can carry a future
          // transaction date typo (2028 in a 2026 filing); the row is
          // kept as disclosed but must not pose as the latest date.
          coverage("congress", "하원 의원 PTR 공시·거래",
            "(SELECT transaction_date FROM congress_ptr_transactions WHERE transaction_date <= date('now'))",
            "transaction_date", "일간 확인 · 최신 공시부터 파싱", 14 * 24 * 60, "House Clerk"),
          coverage("cusip-ftd", "CUSIP 확정 증거 (SEC FTD)", "cusip_symbol_observations", "last_period", "월 2회 파일 · 일간 확인", 45 * 24 * 60, "SEC FTD 공식 파일"),
        ]);
        // VIX curve
        const tenorLabels: Record<string, string> = {
          VIX9D: "9일", VIX: "30일", VIX3M: "3개월", VIX6M: "6개월", VIX1Y: "1년",
        };
        const vixCurve = [];
        for (const tenor of VIX_TENORS) {
          const rows = dedupeByKey(
            await db.select().from(schema.vixTermStructure)
              .where(eq(schema.vixTermStructure.tenor, tenor))
              .orderBy(desc(schema.vixTermStructure.date)).limit(90),
            (r) => r.date,
          ).slice(0, 30);
          const latest = rows[0] ?? null;
          const pick = (back: number) => rows[Math.min(back, rows.length - 1)]?.close ?? null;
          vixCurve.push({
            tenor, labelKo: tenorLabels[tenor] ?? tenor,
            date: latest?.date ?? null, close: latest?.close ?? null,
            weekAgo: rows.length > 5 ? pick(5) : null,
            monthAgo: rows.length > 21 ? pick(21) : null,
          });
        }
        // NY Fed
        const nyfed = [];
        for (const rateType of ["SOFR", "TGCR", "BGCR", "EFFR", "OBFR"]) {
          const rows = dedupeByKey(
            await db.select().from(schema.nyfedRates)
              .where(eq(schema.nyfedRates.rateType, rateType))
              .orderBy(desc(schema.nyfedRates.date)).limit(6),
            (r) => r.date,
          ).slice(0, 2);
          const latest = rows[0];
          if (!latest) continue;
          nyfed.push({
            rateType, date: latest.date, percentRate: latest.percentRate,
            volumeBillions: latest.volumeBillions,
            prevRate: rows[1]?.percentRate ?? null,
          });
        }
        const somaRows = dedupeByKey(
          await db.select().from(schema.somaHoldings)
            .orderBy(desc(schema.somaHoldings.asOfDate)).limit(15),
          (r) => r.asOfDate,
        ).slice(0, 5);
        const somaLatest = somaRows[0] ?? null;
        const soma = somaLatest ? {
          asOfDate: somaLatest.asOfDate, totalUsd: somaLatest.totalUsd,
          billsUsd: somaLatest.billsUsd, notesBondsUsd: somaLatest.notesBondsUsd,
          mbsUsd: somaLatest.mbsUsd,
          change4wUsd: somaLatest.totalUsd !== null && somaRows[4]?.totalUsd != null
            ? somaLatest.totalUsd - (somaRows[4]?.totalUsd ?? 0)
            : null,
        } : null;
        // Energy: latest per series
        const energyRowsAll = await db.all<{
          seriesId: string; labelKo: string; date: string; value: number;
          unit: string; netChange: number | null;
          pctVsYearAgo: number | null; pctVsFiveYearAvg: number | null;
        }>(sql`
          SELECT series_id AS seriesId, label_ko AS labelKo, date, value, unit,
            net_change AS netChange, pct_vs_year_ago AS pctVsYearAgo,
            pct_vs_five_year_avg AS pctVsFiveYearAvg
          FROM energy_inventories
          WHERE (series_id, date) IN (
            SELECT series_id, max(date) FROM energy_inventories GROUP BY series_id)
          ORDER BY label_ko, date DESC`);
        const energyRows = dedupeByKey(energyRowsAll, (r) => r.seriesId);
        // COT latest + prior week per market
        const cotAll = dedupeByKey(
          await db.select().from(schema.cotPositions)
            .orderBy(desc(schema.cotPositions.reportDate)).limit(800),
          (r) => `${r.marketCode}|${r.reportDate}`,
        ).slice(0, 400);
        const cotByMarket = new Map<string, typeof cotAll>();
        for (const r of cotAll) {
          const list = cotByMarket.get(r.marketCode) ?? [];
          if (list.length < 2) list.push(r);
          cotByMarket.set(r.marketCode, list);
        }
        const cot = COT_MARKETS.flatMap((m) => {
          const list = cotByMarket.get(m.code) ?? [];
          const latest = list[0];
          if (!latest) return [];
          const net = latest.noncommLong !== null && latest.noncommShort !== null
            ? latest.noncommLong - latest.noncommShort : null;
          const prev = list[1];
          const prevNet = prev && prev.noncommLong !== null && prev.noncommShort !== null
            ? prev.noncommLong - prev.noncommShort : null;
          return [{
            marketCode: m.code, labelKo: m.labelKo,
            reportDate: latest.reportDate,
            openInterest: latest.openInterest,
            noncommNet: net,
            noncommNetChange: net !== null && prevNet !== null ? net - prevNet : null,
            managedMoneyNet: latest.managedMoneyLong !== null && latest.managedMoneyShort !== null
              ? latest.managedMoneyLong - latest.managedMoneyShort : null,
            netPctOfOi: net !== null && latest.openInterest
              ? (net / latest.openInterest) * 100 : null,
          }];
        });
        const topDaysToCover = await db.all<{
          symbol: string; settlementDate: string; daysToCover: number | null;
          currentShort: number; changePct: number | null;
        }>(sql`
          SELECT symbol, settlement_date AS settlementDate,
            days_to_cover AS daysToCover, current_short AS currentShort,
            change_pct AS changePct
          FROM short_interest
          WHERE settlement_date = (SELECT max(settlement_date) FROM short_interest)
            AND days_to_cover IS NOT NULL AND avg_daily_volume > 100000
            AND symbol IN (SELECT symbol FROM universe_members WHERE listed = 1)
          ORDER BY days_to_cover DESC LIMIT 45`);
        const topShortRatio = await db.all<{
          symbol: string; date: string; shortRatioPct: number | null;
          totalVolume: number;
        }>(sql`
          SELECT symbol, date, short_ratio_pct AS shortRatioPct,
            total_volume AS totalVolume
          FROM short_volume_daily
          WHERE date = (SELECT max(date) FROM short_volume_daily)
            AND total_volume > 1000000
          ORDER BY short_ratio_pct DESC LIMIT 45`);
        const insiderRecent = await db.select().from(schema.insiderTransactions)
          .where(sql`${schema.insiderTransactions.code} IN ('P', 'S')`)
          .orderBy(desc(schema.insiderTransactions.transactionDate)).limit(20);
        const managers13f = await db.all<{
          managerCik: string; managerName: string; reportPeriod: string;
          filedDate: string | null; holdings: number; totalValueUsd: number | null;
          periodsStored: number;
        }>(sql`
          SELECT h.manager_cik AS managerCik, h.manager_name AS managerName,
            h.report_period AS reportPeriod, max(h.filed_date) AS filedDate,
            count(*) AS holdings, sum(h.value_usd) AS totalValueUsd,
            (SELECT count(DISTINCT report_period) FROM institutional_holdings
              WHERE manager_cik = h.manager_cik) AS periodsStored
          FROM institutional_holdings h
          WHERE h.manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})
            AND (h.manager_cik, h.report_period) IN (
              SELECT manager_cik, max(report_period)
              FROM institutional_holdings GROUP BY manager_cik)
          GROUP BY h.manager_cik, h.manager_name, h.report_period
          ORDER BY totalValueUsd DESC`);
        const holdingsSummaryRows = await db.all<{
          rows: number; confirmed: number; periods: number;
          managers_with_history: number;
        }>(sql`
          SELECT count(*) AS rows,
            sum(CASE WHEN security_id IS NOT NULL THEN 1 ELSE 0 END) AS confirmed,
            (SELECT count(DISTINCT report_period) FROM institutional_holdings) AS periods,
            (SELECT count(*) FROM (
              SELECT manager_cik FROM institutional_holdings
              WHERE manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})
              GROUP BY manager_cik HAVING count(DISTINCT report_period) >= 2
            )) AS managers_with_history
          FROM institutional_holdings
          WHERE manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})`);
        const insiderCoverageRows = await db.all<{
          core_total: number; core_checked: number;
          extended_checked: number; with_records: number;
        }>(sql`
          SELECT
            sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
              THEN 1 ELSE 0 END) AS core_total,
            sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'core'
              AND s.last_checked_at >= ${Date.now() - 21 * 86400_000}
              THEN 1 ELSE 0 END) AS core_checked,
            sum(CASE WHEN COALESCE(u.grade, u.provisional_grade) = 'extended'
              AND s.last_checked_at >= ${Date.now() - 21 * 86400_000}
              THEN 1 ELSE 0 END) AS extended_checked,
            (SELECT count(DISTINCT symbol) FROM insider_transactions) AS with_records
          FROM universe_members u
          LEFT JOIN insider_collection_state s ON s.symbol = u.symbol
          WHERE u.listed = 1 AND u.security_type IN ('common', 'adr')`);
        const congressTransactions = await db.all<{
          memberName: string; ownerCode: string | null;
          assetName: string; ticker: string | null;
          assetType: string | null; transactionType: string;
          transactionDate: string | null; notificationDate: string | null;
          amountLabel: string | null; filingDate: string | null;
          sourceUrl: string;
        }>(sql`
          SELECT f.member_name AS memberName, t.owner_code AS ownerCode,
            t.asset_name AS assetName, t.ticker AS ticker,
            t.asset_type AS assetType,
            t.transaction_type AS transactionType,
            t.transaction_date AS transactionDate,
            t.notification_date AS notificationDate,
            t.amount_label AS amountLabel, f.filing_date AS filingDate,
            t.source_url AS sourceUrl
          FROM congress_ptr_transactions t
          JOIN congress_ptr_filings f ON f.doc_id = t.doc_id
          ORDER BY f.filing_date DESC, min(t.transaction_date, f.filing_date) DESC, t.id DESC
          LIMIT 25`);
        const congressParseRows = await db.all<{
          filings: number; parsed: number; no_text: number;
          failed: number; transactions: number;
        }>(sql`
          SELECT
            (SELECT count(*) FROM congress_ptr_filings) AS filings,
            sum(CASE WHEN status = 'parsed' THEN 1 ELSE 0 END) AS parsed,
            sum(CASE WHEN status = 'no_text' THEN 1 ELSE 0 END) AS no_text,
            sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            (SELECT count(*) FROM congress_ptr_transactions) AS transactions
          FROM congress_ptr_parse_state`);
        const congressRecent = await db.select().from(schema.congressPtrFilings)
          .orderBy(desc(schema.congressPtrFilings.filingDate)).limit(15);
        return {
          sources, vixCurve, nyfed, soma,
          energy: energyRows, cot,
          topDaysToCover: dedupeByKey(topDaysToCover, (r) => r.symbol).slice(0, 15),
          topShortRatio: dedupeByKey(topShortRatio, (r) => r.symbol).slice(0, 15),
          insiderRecent: insiderRecent.map((r) => ({
            symbol: r.symbol, ownerName: r.ownerName,
            relationship: r.relationship, ownerTitle: r.ownerTitle,
            transactionDate: r.transactionDate, code: r.code,
            shares: r.shares, price: r.price, valueUsd: r.valueUsd,
            sourceUrl: r.sourceUrl,
          })),
          managers13f: managers13f.map((m) => ({
            ...m, holdings: Number(m.holdings),
            periodsStored: Number(m.periodsStored),
            stalePeriod: m.reportPeriod < expected13FPeriod(),
          })),
          expected13fPeriod: expected13FPeriod(),
          holdings13fSummary: {
            rows: Number(holdingsSummaryRows[0]?.rows ?? 0),
            confirmedRows: Number(holdingsSummaryRows[0]?.confirmed ?? 0),
            confirmedPct: Number(holdingsSummaryRows[0]?.rows ?? 0) > 0
              ? (Number(holdingsSummaryRows[0]?.confirmed ?? 0)
                / Number(holdingsSummaryRows[0]?.rows ?? 1)) * 100
              : null,
            periods: Number(holdingsSummaryRows[0]?.periods ?? 0),
            managersWithHistory:
              Number(holdingsSummaryRows[0]?.managers_with_history ?? 0),
          },
          insiderCoverage: {
            coreTotal: Number(insiderCoverageRows[0]?.core_total ?? 0),
            coreChecked21d: Number(insiderCoverageRows[0]?.core_checked ?? 0),
            extendedChecked21d:
              Number(insiderCoverageRows[0]?.extended_checked ?? 0),
            symbolsWithRecords:
              Number(insiderCoverageRows[0]?.with_records ?? 0),
          },
          congressTransactions,
          congressParseSummary: {
            filings: Number(congressParseRows[0]?.filings ?? 0),
            parsed: Number(congressParseRows[0]?.parsed ?? 0),
            noText: Number(congressParseRows[0]?.no_text ?? 0),
            failed: Number(congressParseRows[0]?.failed ?? 0),
            pending: Math.max(0,
              Number(congressParseRows[0]?.filings ?? 0)
              - Number(congressParseRows[0]?.parsed ?? 0)
              - Number(congressParseRows[0]?.no_text ?? 0)
              - Number(congressParseRows[0]?.failed ?? 0)),
            transactions: Number(congressParseRows[0]?.transactions ?? 0),
          },
          congressRecent: congressRecent.map((r) => ({
            memberName: r.memberName, stateDistrict: r.stateDistrict,
            filingDate: r.filingDate, pdfUrl: r.pdfUrl,
          })),
          limitsKo: [
            "CBOE 지연 옵션 체인은 이 실행 환경에서 Cloudflare 403으로 차단돼 수집하지 못했습니다. VIX 기간구조는 CBOE 공식 지수 이력(9일·30일·3·6개월·1년)으로 제공합니다.",
            "EIA 석유 주간 파일은 Akamai 403으로 막히고 EIA API는 키가 필요해, 원유·휘발유·증류유 재고는 기존 FRED 채널의 EIA 공식 시리즈(WCESTUS1·WGTSTUS1·WDISTUS1)로 수집합니다. 천연가스 저장량은 EIA에서 직접 수집합니다.",
            "의회 의원 거래는 하원 PTR 전자 제출 PDF의 텍스트 레이어를 파싱해 종목·거래 유형·일자·금액 구간을 저장합니다. 종이 스캔본은 텍스트가 없어 파싱 불가로 기록하고 내용을 재구성하지 않으며, 금액은 공시 구간 그대로라 중간값을 만들지 않습니다. 상원 eFD는 기계 판독 가능한 대량 표면이 없어 수집하지 않고, 비공식 미러는 쓰지 않습니다.",
            "13F는 분기말 기준 45일 뒤 공시되는 롱 포지션만 담습니다. SEC FTD로 확정된 CUSIP 연결과 회사명 정규화 매칭 후보를 구분해 표시하며, 모호한 이름은 미연결로 남습니다. 뱅가드는 2026년부터 자회사 5곳이 나눠 보고해 각각 추적합니다. 내부자 거래는 핵심·확장급 순환으로 확인하고 비파생 거래만 수집합니다.",
            "일별 공매도 거래량 비율은 거래소 보고 거래량 기준이라 전체 시장 공매도 잔고와 다릅니다. 잔고는 FINRA 월 2회 결제일 기준입니다.",
          ],
        };
      },
    }),

    getTickerFreeData: defineAction({
      description:
        "Free official data for one ticker: FINRA short-interest history (settlement dates, days to cover), recent daily short-volume ratio, SEC Form 4 insider transactions with 90-day open-market buy/sell totals, and 13F holders among the 24 tracked managers, preferring SEC FTD-confirmed CUSIP identity (security_id) over normalized issuer-name matches and labeling each holder confirmed or name_match. Missing coverage stays empty — never synthesized.",
      request: z.object({ symbol: symbolSchema }),
      response: z.object({
        symbol: z.string(),
        shortInterest: z.array(z.object({
          settlementDate: z.string(), currentShort: z.number(),
          previousShort: num(), avgDailyVolume: num(),
          daysToCover: num(), changePct: num(),
        })),
        shortVolume: z.array(z.object({
          date: z.string(), shortRatioPct: num(), totalVolume: z.number(),
        })),
        insider: z.array(z.object({
          ownerName: z.string(), relationship: z.string().nullable(),
          ownerTitle: z.string().nullable(), transactionDate: z.string(),
          filedDate: z.string().nullable(), code: z.string(),
          shares: num(), price: num(), valueUsd: num(),
          sharesOwnedAfter: num(), sourceUrl: z.string(),
        })),
        insiderNet90d: z.object({
          buyValueUsd: z.number(), sellValueUsd: z.number(),
          buyCount: z.number(), sellCount: z.number(),
        }),
        holders13f: z.array(z.object({
          managerName: z.string(), reportPeriod: z.string(),
          shares: num(), valueUsd: num(), issuerName: z.string(),
          linkType: z.enum(["confirmed", "name_match"]),
          confirmedSymbol: z.string().nullable(),
          nameMatchedSymbol: z.string().nullable(),
        })),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const symbol = args.symbol;
        const altSymbol = symbol.replace(".", "/");
        const si = dedupeByKey(
          await db.select().from(schema.shortInterest)
            .where(sql`${schema.shortInterest.symbol} IN (${symbol}, ${altSymbol})`)
            .orderBy(desc(schema.shortInterest.settlementDate)).limit(36),
          (r) => r.settlementDate,
        ).slice(0, 12);
        const sv = dedupeByKey(
          await db.select().from(schema.shortVolumeDaily)
            .where(sql`${schema.shortVolumeDaily.symbol} IN (${symbol}, ${altSymbol})`)
            .orderBy(desc(schema.shortVolumeDaily.date)).limit(90),
          (r) => r.date,
        ).slice(0, 30);
        const insider = await db.select().from(schema.insiderTransactions)
          .where(eq(schema.insiderTransactions.symbol, symbol))
          .orderBy(desc(schema.insiderTransactions.transactionDate)).limit(40);
        const cutoff90 = daysAgo(90);
        const recent = insider.filter((r) => r.transactionDate >= cutoff90);
        const buys = recent.filter((r) => r.code === "P");
        const sells = recent.filter((r) => r.code === "S");
        // Confirmed identity first: holdings stamped with this
        // symbol's security_id belong here even when the name match
        // pointed at a sister share class; name-matched rows count
        // only while unconfirmed, and are labeled as candidates.
        const securityRows = await db.all<{ security_id: number }>(sql`
          SELECT security_id FROM security_tickers
          WHERE ticker = ${symbol} AND valid_to IS NULL LIMIT 1`);
        const securityId = securityRows[0]?.security_id ?? null;
        const holders = await db.all<{
          managerName: string; reportPeriod: string;
          shares: number | null; valueUsd: number | null; issuerName: string;
          linkType: "confirmed" | "name_match";
          confirmedSymbol: string | null;
          nameMatchedSymbol: string | null;
        }>(sql`
          SELECT h.manager_name AS managerName,
            h.report_period AS reportPeriod,
            sum(h.shares) AS shares, sum(h.value_usd) AS valueUsd,
            max(h.issuer_name) AS issuerName,
            CASE WHEN max(h.security_id) IS NOT NULL
              THEN 'confirmed' ELSE 'name_match' END AS linkType,
            CASE WHEN max(h.security_id) IS NOT NULL
              THEN ${symbol} ELSE NULL END AS confirmedSymbol,
            max(h.symbol) AS nameMatchedSymbol
          FROM institutional_holdings h
          WHERE ((${securityId} IS NOT NULL AND h.security_id = ${securityId})
              OR (h.security_id IS NULL AND h.symbol = ${symbol}))
            AND h.manager_cik IN (${sql.raw(TRACKED_13F_CIKS_SQL)})
            AND (h.manager_cik, h.report_period) IN (
              SELECT manager_cik, max(report_period)
              FROM institutional_holdings GROUP BY manager_cik)
          GROUP BY h.manager_cik, h.manager_name, h.report_period
          ORDER BY valueUsd DESC LIMIT 20`);
        return {
          symbol,
          shortInterest: si.map((r) => ({
            settlementDate: r.settlementDate, currentShort: r.currentShort,
            previousShort: r.previousShort, avgDailyVolume: r.avgDailyVolume,
            daysToCover: r.daysToCover, changePct: r.changePct,
          })),
          shortVolume: sv.map((r) => ({
            date: r.date, shortRatioPct: r.shortRatioPct,
            totalVolume: r.totalVolume,
          })),
          insider: insider.map((r) => ({
            ownerName: r.ownerName, relationship: r.relationship,
            ownerTitle: r.ownerTitle, transactionDate: r.transactionDate,
            filedDate: r.filedDate, code: r.code, shares: r.shares,
            price: r.price, valueUsd: r.valueUsd,
            sharesOwnedAfter: r.sharesOwnedAfter, sourceUrl: r.sourceUrl,
          })),
          insiderNet90d: {
            buyValueUsd: buys.reduce((s, r) => s + (r.valueUsd ?? 0), 0),
            sellValueUsd: sells.reduce((s, r) => s + (r.valueUsd ?? 0), 0),
            buyCount: buys.length, sellCount: sells.length,
          },
          holders13f: holders,
          notesKo: [
            "공매도 잔고는 FINRA 월 2회 결제일 기준, 일별 비율은 Reg SHO 보고 거래량 기준입니다.",
            "내부자 거래는 SEC Form 4 비파생 거래만 표시합니다. P=시장 매수, S=시장 매도, A=부여, M=옵션 행사, F=세금 납부, G=증여.",
            "13F 보유는 추적 매니저 24곳의 최신 분기 공시 기준입니다. 확정 표시는 SEC FTD CUSIP로 확인된 연결, 이름 매칭 표시는 회사명 정규화 후보입니다. 전체 기관 보유가 아닙니다.",
          ],
        };
      },
    }),

    getCotHistory: defineAction({
      description:
        "CFTC COT weekly history for one futures market code: open interest, noncommercial (speculator) long/short/net, commercial net, and managed-money net where the disaggregated report covers the market, oldest first for charting.",
      request: z.object({ marketCode: z.string().trim().min(1).max(12) }),
      response: z.object({
        marketCode: z.string(), labelKo: z.string(),
        rows: z.array(z.object({
          reportDate: z.string(), openInterest: num(),
          noncommNet: num(), commNet: num(), managedMoneyNet: num(),
          netPctOfOi: num(),
        })),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const rows = dedupeByKey(
          await db.select().from(schema.cotPositions)
            .where(eq(schema.cotPositions.marketCode, args.marketCode))
            .orderBy(schema.cotPositions.reportDate).limit(320),
          (r) => r.reportDate,
        ).slice(-160);
        return {
          marketCode: args.marketCode,
          labelKo: rows[0]?.labelKo ?? args.marketCode,
          rows: rows.map((r) => {
            const net = r.noncommLong !== null && r.noncommShort !== null
              ? r.noncommLong - r.noncommShort : null;
            return {
              reportDate: r.reportDate, openInterest: r.openInterest,
              noncommNet: net,
              commNet: r.commLong !== null && r.commShort !== null
                ? r.commLong - r.commShort : null,
              managedMoneyNet: r.managedMoneyLong !== null && r.managedMoneyShort !== null
                ? r.managedMoneyLong - r.managedMoneyShort : null,
              netPctOfOi: net !== null && r.openInterest
                ? (net / r.openInterest) * 100 : null,
            };
          }),
        };
      },
    }),

    get13FManager: defineAction({
      description:
        "Top 13F holdings for one tracked manager from its latest stored report period, with share/value change versus the previous stored period when available. Values are as filed (USD); put/call positions are labeled.",
      request: z.object({ managerCik: z.string().trim().min(1).max(12) }),
      response: z.object({
        managerCik: z.string(), managerName: z.string().nullable(),
        reportPeriod: z.string().nullable(), prevPeriod: z.string().nullable(),
        holdings: z.array(z.object({
          issuerName: z.string(), symbol: z.string().nullable(),
          confirmedSymbol: z.string().nullable(),
          linkType: z.enum(["confirmed", "name_match", "unmatched"]),
          cusip: z.string(), shares: num(), valueUsd: num(),
          putCall: z.string().nullable(), prevShares: num(),
          shareChangePct: num(),
        })),
        totalValueUsd: num(), holdingsCount: z.number(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const periods = await db.all<{ p: string }>(sql`
          SELECT DISTINCT report_period AS p FROM institutional_holdings
          WHERE manager_cik = ${args.managerCik} ORDER BY p DESC LIMIT 2`);
        const period = periods[0]?.p ?? null;
        const prevPeriod = periods[1]?.p ?? null;
        if (!period) {
          return {
            managerCik: args.managerCik, managerName: null,
            reportPeriod: null, prevPeriod: null, holdings: [],
            totalValueUsd: null, holdingsCount: 0,
          };
        }
        const rows = await db.select().from(schema.institutionalHoldings)
          .where(sql`${schema.institutionalHoldings.managerCik} = ${args.managerCik}
            AND ${schema.institutionalHoldings.reportPeriod} = ${period}`)
          .orderBy(desc(schema.institutionalHoldings.valueUsd));
        const prevByCusip = new Map<string, number>();
        if (prevPeriod) {
          const prev = await db.all<{ cusip: string; shares: number | null }>(sql`
            SELECT cusip, sum(shares) AS shares FROM institutional_holdings
            WHERE manager_cik = ${args.managerCik} AND report_period = ${prevPeriod}
            GROUP BY cusip`);
          for (const p of prev) {
            if (p.shares !== null) prevByCusip.set(p.cusip, p.shares);
          }
        }
        // Aggregate duplicate CUSIP lines (multiple classes/managers).
        const byCusip = new Map<string, (typeof rows)[number] & {
          aggShares: number; aggValue: number;
        }>();
        for (const r of rows) {
          const key = `${r.cusip}|${r.putCall ?? ""}`;
          const existing = byCusip.get(key);
          if (existing) {
            existing.aggShares += r.shares ?? 0;
            existing.aggValue += r.valueUsd ?? 0;
          } else {
            byCusip.set(key, {
              ...r, aggShares: r.shares ?? 0, aggValue: r.valueUsd ?? 0,
            });
          }
        }
        const aggregated = [...byCusip.values()]
          .sort((a, b) => b.aggValue - a.aggValue);
        const confirmedTickers = new Map(
          (await db.all<{ security_id: number; ticker: string }>(sql`
            SELECT security_id, ticker FROM security_tickers
            WHERE valid_to IS NULL`))
            .map((r) => [r.security_id, r.ticker] as const),
        );
        return {
          managerCik: args.managerCik,
          managerName: rows[0]?.managerName ?? null,
          reportPeriod: period, prevPeriod,
          holdings: aggregated.slice(0, 40).map((r) => {
            const prevShares = prevByCusip.get(r.cusip) ?? null;
            const confirmedSymbol = r.securityId !== null
              ? confirmedTickers.get(r.securityId) ?? null : null;
            return {
              issuerName: r.issuerName, symbol: r.symbol,
              confirmedSymbol,
              linkType: r.securityId !== null
                ? "confirmed" as const
                : r.symbol ? "name_match" as const : "unmatched" as const,
              cusip: r.cusip,
              shares: r.aggShares || null, valueUsd: r.aggValue || null,
              putCall: r.putCall, prevShares,
              shareChangePct: prevShares !== null && prevShares > 0
                ? ((r.aggShares - prevShares) / prevShares) * 100 : null,
            };
          }),
          totalValueUsd: aggregated.reduce((s, r) => s + r.aggValue, 0) || null,
          holdingsCount: aggregated.length,
        };
      },
    }),
  };
  return actions;
}
