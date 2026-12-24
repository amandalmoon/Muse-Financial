// P0/P1 detail-roadmap actions (2026-12-21): adjusted prices and
// total return, SEC all-filer stream, quarantine review queue, real
// portfolio ledger, policy/liquidity/surprise panel, ticker-tagged
// news with event-price reaction, workspace layout/export/annotations,
// and partial consensus/options where a free source was verified.
//
// Honesty caps (verified 2026-12-21 from this environment):
// - Yahoo chart works (adjclose + dividend/split events); Stooq is
//   bot-blocked, Nasdaq dividend/option endpoints time out, CME fed
//   funds futures time out. Total return exists only where adjusted
//   closes were actually collected; there is no futures-implied policy
//   path and no official free option chain — those panels say so.
// - Finnhub estimates are premium; consensus here is only what the
//   earnings calendar already stored (EPS/revenue estimate vs actual).
// - A quarantine review records a human disposition beside the gate
//   verdict; it never releases or alters the gate.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { idempotencyKeySchema, withIdempotency } from "./idempotency";
import {
collectSecFilingStream,
collectTreasuryAuctionResults,
collectYahooHistory,
INSTRUMENTS,
} from "./providers";
import { collectPriceCompletionChunk } from "./price-completion";
import { recordConsensusSeen } from "./linkage";
import { collect13F, collectCongressPtr, collectInsider } from "./freedata";
import { loadFacts } from "./financials-store";
import {
RATIO_CONCEPTS,
annualHistory,
latestAnnual,
latestInstant,
type FactRow,
} from "./terminal";
import { screenerGates } from "./plausibility";
import {
adjustedReturnPct,
rebalanceTrades,
screenerRatios,
surpriseZScore,
} from "./finance-math";

const num = () => z.number().nullable();
const symbolSchema = z.string().trim().min(1).max(12)
  .transform((s) => s.toUpperCase());

async function readSetting(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx.db<typeof schema>().select()
    .from(schema.settings).where(eq(schema.settings.key, key)).limit(1);
  return rows[0]?.value ?? null;
}
async function writeSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  await ctx.db<typeof schema>().insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

type WorkspacePanel = { key: string; width: "half" | "full" };
const DEFAULT_WORKSPACE_PANELS: WorkspacePanel[] = [
  { key: "adjusted", width: "full" },
  { key: "ledger", width: "full" },
  { key: "policy", width: "half" },
  { key: "news", width: "half" },
  { key: "quarantine", width: "half" },
  { key: "sec", width: "half" },
  { key: "consensus", width: "full" },
];

/** Saved workspace layout + version (P1-4). Legacy stored value is a
 * bare panels array (version 0); new saves store { panels, version }.
 * Invalid entries are dropped; an empty result falls back to the
 * default layout but keeps the stored version so a save based on it
 * is not spuriously rejected. */
async function loadWorkspaceLayout(
  ctx: Ctx,
): Promise<{ panels: WorkspacePanel[]; version: number }> {
  const raw = await readSetting(ctx, "workspace_layout_v1");
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const record = (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      ? parsed as { panels?: unknown; version?: unknown }
      : null;
    const list: unknown = Array.isArray(parsed) ? parsed : record?.panels;
    const version = typeof record?.version === "number" && record.version >= 0
      ? Math.floor(record.version)
      : 0;
    if (Array.isArray(list) && list.length > 0) {
      const panels = list.filter(
        (p): p is WorkspacePanel =>
          typeof p === "object" && p !== null
          && typeof (p as { key?: unknown }).key === "string"
          && ((p as { width?: unknown }).width === "half"
            || (p as { width?: unknown }).width === "full"),
      );
      if (panels.length > 0) return { panels, version };
    }
    return { panels: DEFAULT_WORKSPACE_PANELS, version };
  } catch {
    return { panels: DEFAULT_WORKSPACE_PANELS, version: 0 };
  }
}

/** Latest canonical close per symbol (source-priority view, P0-4). */
async function latestCloses(
  ctx: Ctx, symbols: string[],
): Promise<Map<string, { date: string; close: number; source: string }>> {
  const out = new Map<string, { date: string; close: number; source: string }>();
  if (symbols.length === 0) return out;
  const rows = await ctx.db<typeof schema>().all<{
    symbol: string; date: string; close: number; source: string;
  }>(sql`
    SELECT symbol, date, close, source FROM price_history_canonical
    WHERE symbol IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)})
      AND (symbol, date) IN (
        SELECT symbol, max(date) FROM price_history_canonical
        WHERE symbol IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)})
        GROUP BY symbol
      )`);
  for (const r of rows) out.set(r.symbol, { date: r.date, close: r.close, source: r.source });
  return out;
}

async function latestIndicator(
  ctx: Ctx, seriesPk: string,
): Promise<{ value: number; periodDate: string } | null> {
  const rows = await ctx.db<typeof schema>().select({
    value: schema.indicatorObservations.value,
    periodDate: schema.indicatorObservations.periodDate,
  }).from(schema.indicatorObservations)
    .where(eq(schema.indicatorObservations.seriesPk, seriesPk))
    .orderBy(desc(schema.indicatorObservations.periodDate)).limit(1);
  return rows[0] ?? null;
}

// Latest consensus snapshot per (symbol, period, source) with its
// revision count (P0-4): consensus_snapshots keeps every revision as
// its own as_of row, so reads must pick the newest as_of instead of
// treating history rows as separate reports.
interface ConsensusRow {
  symbol: string;
  period: string;
  reportDate: string | null;
  epsEstimate: number | null;
  revenueEstimate: number | null;
  epsActual: number | null;
  revenueActual: number | null;
  source: string;
  asOfMs: number;
  revisions: number;
}

async function latestConsensus(
  db: ReturnType<Ctx["db"]>,
  symbol: string,
  limit: number,
): Promise<ConsensusRow[]> {
  const rows = await db.all<ConsensusRow>(sql`
    SELECT symbol, period, report_date AS reportDate,
           eps_estimate AS epsEstimate, revenue_estimate AS revenueEstimate,
           eps_actual AS epsActual, revenue_actual AS revenueActual,
           source, as_of AS asOfMs, revisions
    FROM (
      SELECT *,
             ROW_NUMBER() OVER (
               PARTITION BY symbol, period, source ORDER BY as_of DESC
             ) AS rn,
             COUNT(*) OVER (PARTITION BY symbol, period, source) AS revisions
      FROM consensus_snapshots
      ${symbol ? sql`WHERE symbol = ${symbol}` : sql``}
    )
    WHERE rn = 1
    ORDER BY report_date DESC, symbol ASC
    LIMIT ${limit}`);
  return rows.map((r) => ({ ...r, revisions: Number(r.revisions) }));
}


// Stage 3 news-tag precision: bare uppercase words are not tickers.
// Single-letter and ordinary-English-word tickers require an explicit
// market notation ($NVDA, (NVDA), NASDAQ: NVDA) or a company-name /
// Korean-alias match; macro acronyms never auto-tag by themselves.
const GENERIC_TICKER_WORDS = new Set([
  "A", "ALL", "ON", "IT", "SO", "BE", "GO", "NOW", "ARE", "ANY", "CAN",
  "FOR", "HAS", "HER", "HIS", "HOW", "ITS", "KEY", "LOW", "MAN", "MAY",
  "NEW", "ONE", "OUT", "OWN", "SEE", "TWO", "WAY", "WIN", "YES", "AI",
  "US", "UK", "EU", "EV", "CEO", "CFO", "GDP", "CPI", "PPI", "PCE",
  "FOMC", "FED", "SEC", "ETF", "IPO", "EPS", "ISM", "PMI", "OPEC",
  "NATO", "DOW", "NYSE", "NASDAQ", "AMEX", "EST", "EDT", "KST", "UTC",
  "ICE", "DNA", "SNAP", "DEI", "DC", "AP", "HHS", "FDA", "IRS", "DHS",
  "FBI", "CIA", "DOJ", "EPA", "FTC", "FCC", "FAA", "TSA", "NASA",
  "CDC", "NIH", "WHO", "IMF", "WTO", "UN", "WTI", "BILL", "CASH",
  "LOAN", "BOND", "FUND", "BANK", "GOLD", "OIL", "GAS", "NEWS",
  "DATA", "TECH", "CARE", "LIFE", "HOME", "WORK", "PLAY", "REAL",
  "CAR", "API", "LNG", "BDC", "NOC", "SPAC", "CEO", "CFO", "COO",
  "CCC", "PBM", "DEA", "BOE", "CMS", "SMR",
]);
const GENERIC_NAME_HEADS = new Set([
  "american", "united", "general", "first", "national", "global",
  "international", "western", "eastern", "northern", "southern",
  "central", "pacific", "atlantic", "capital", "financial", "energy",
  "health", "medical", "technology", "technologies", "systems",
  "solutions", "holdings", "group", "bank", "bancorp", "pharma",
  "therapeutics", "industries", "resources", "properties", "realty",
  "partners", "management", "services", "brands", "foods", "stores",
  "access", "agree", "advance", "bill", "cash", "credit", "focus",
  "liquidity", "match", "mount", "people", "ready", "rising",
  "security", "social", "sports", "stock", "trump", "valley", "state",
  "union", "liberty", "freedom", "eagle", "summit", "pioneer",
  "heritage", "community", "citizens", "republic", "federal",
  "commerce", "exchange", "market", "nasdaq", "nyse", "snap",
  "genius", "bullish", "here", "post", "super", "target", "service",
  "block", "visa", "shell", "ford", "bridge", "harbor", "summit",
  "city", "waters", "founder", "quantum", "grande", "ouster",
  "amplitude", "troops",
]);
const KOREAN_TICKER_ALIASES: Record<string, string[]> = {
  NVDA: ["엔비디아"], AAPL: ["애플"], MSFT: ["마이크로소프트"],
  TSLA: ["테슬라"], AMZN: ["아마존"], GOOGL: ["알파벳", "구글"],
  META: ["메타"], AVGO: ["브로드컴"], INTC: ["인텔"], MU: ["마이크론"],
  NFLX: ["넷플릭스"], CRM: ["세일즈포스"], ORCL: ["오라클"],
  ADBE: ["어도비"], QCOM: ["퀄컴"], AMAT: ["어플라이드머티리얼즈"],
  LRCX: ["램리서치"], JPM: ["JP모건", "JPMorgan"],
  BAC: ["뱅크오브아메리카"], WFC: ["웰스파고"], GS: ["골드만삭스"],
  MS: ["모건스탠리"], XOM: ["엑슨모빌"], CVX: ["셰브런"],
  WMT: ["월마트"], COST: ["코스트코"], HD: ["홈디포"],
  PG: ["프록터앤갬블"], KO: ["코카콜라"], PEP: ["펩시코"],
  MCD: ["맥도날드"], NKE: ["나이키"], DIS: ["디즈니"], BA: ["보잉"],
  CAT: ["캐터필러"], UNH: ["유나이티드헬스"], LLY: ["일라이릴리"],
  JNJ: ["존슨앤드존슨"], PFE: ["화이자"], MRK: ["머크"], ABBV: ["애브비"],
  TSM: ["TSMC", "대만반도체"], PLTR: ["팔란티어"],
  SMCI: ["슈퍼마이크로"], COIN: ["코인베이스"], HOOD: ["로빈후드"],
  UBER: ["우버"], ABNB: ["에어비앤비"], SHOP: ["쇼피파이"],
  PYPL: ["페이팔"], SPOT: ["스포티파이"], RBLX: ["로블록스"],
  BABA: ["알리바바"], PDD: ["핀둬둬"], BIDU: ["바이두"], JD: ["징둥"],
  NIO: ["니오"], LI: ["리오토"], XPEV: ["샤오펑"],
};
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function distinctiveNamePhrases(name: string): string[] {
  const stripped = name
    .replace(/\b(Inc\.?|Corp\.?|Corporation|Company|Co\.?|Ltd\.?|LLC|PLC|LP|Holdings?|Group|The|Class\s+[A-C]|Common Stock|Ordinary Shares?)\b.*$/i, "")
    .replace(/[,.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length < 4) return [];
  const words = stripped.split(" ").filter(Boolean);
  // A one-word legal name (Intel, Moderna) is distinctive unless it
  // is an ordinary English word (Bill, Access, Social). The first
  // word of a multiword name is never enough: "Trump" the president
  // is not Trump Media, "Credit" is not Credit Acceptance.
  if (words.length === 1 && GENERIC_NAME_HEADS.has(stripped.toLowerCase())) {
    return [];
  }
  const phrases = [stripped];
  if (words.length >= 3) phrases.push(words.slice(0, 2).join(" "));
  return [...new Set(phrases.filter((x) => x.length >= 4))];
}

export function createRoadmapActions(deps: {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  defaultContactEmail: string;
}) {
  const actions = {
    // ------------------------------------------------ adjusted prices
    collectAdjustedPrices: defineAction({
      description:
        "Collects dividend/split-adjusted closes and corporate actions from the Yahoo chart endpoint (verified free surface; stored as source yahoo-chart, separate from Nasdaq vendor closes) for tracked instruments, the watchlist, explicit symbols, a chunk of top-500 members, or the stage-2 price-completion rotation over core/extended grades (incomplete or stale adjusted coverage first, complete-and-fresh symbols skipped), and gap-fills missing daily bars without ever overwriting Nasdaq bars. Returns per-run counts, failures and the remaining incomplete count for grade scopes.",
      request: z.object({
        scope: z.enum(["tracked", "watchlist", "top500", "symbols", "core", "extended", "core-extended"]).default("tracked"),
        symbols: z.array(symbolSchema).max(60).default([]),
        maxSymbols: z.number().int().min(1).max(120).default(30),
        range: z.enum(["1y", "5y", "10y", "max"]).default("5y"),
      }),
      response: z.object({
        processed: z.number(), succeeded: z.number(),
        adjustedRows: z.number(), barRowsInserted: z.number(),
        corporateActions: z.number(), failures: z.array(z.string()),
        symbols: z.array(z.string()),
        remainingIncomplete: z.number().nullable(),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        if (args.scope === "core" || args.scope === "extended"
          || args.scope === "core-extended") {
          const grades = args.scope === "core-extended"
            ? ["core", "extended"] as const
            : [args.scope] as const;
          const result = await collectPriceCompletionChunk(
            ctx, args.maxSymbols, [...grades],
          );
          invalidate(ctx, "adjusted", "operations", "universe");
          return {
            ...result,
            noteKo: `가격 완결 순환: 핵심·확장급 중 조정주가 미완결·노후 종목부터 수집했습니다. 남은 미완결 약 ${result.remainingIncomplete.toLocaleString("ko-KR")}종목은 30분 전체 수집이 이어서 채웁니다. 조정종가는 Yahoo chart(비공식 무료 표면) 값으로 Nasdaq 종가와 분리 저장하고, 일봉은 빈 날짜만 채웁니다.`,
          };
        }
        let symbols: string[] = [];
        if (args.scope === "symbols") {
          symbols = [...new Set(args.symbols)];
        } else if (args.scope === "watchlist") {
          const rows = await db.select().from(schema.watchlist);
          symbols = rows.map((r) => r.ticker.toUpperCase());
        } else if (args.scope === "top500") {
          // Stalest adjusted coverage first, largest cap tie-break, so
          // repeated chunks walk the whole top-500.
          const members = await db.select({
            symbol: schema.universeMembers.symbol,
            marketCap: schema.universeMembers.marketCap,
          }).from(schema.universeMembers)
            .where(eq(schema.universeMembers.active, true));
          const coverage = await db.all<{ symbol: string; last: string | null }>(sql`
            SELECT symbol, max(date) AS last FROM adjusted_prices GROUP BY symbol`);
          const lastBy = new Map(coverage.map((c) => [c.symbol, c.last]));
          symbols = members
            .sort((a, b) => {
              const la = lastBy.get(a.symbol) ?? "";
              const lb = lastBy.get(b.symbol) ?? "";
              return la !== lb
                ? la.localeCompare(lb)
                : (b.marketCap ?? 0) - (a.marketCap ?? 0);
            })
            .map((m) => m.symbol);
        } else {
          const watch = await db.select().from(schema.watchlist);
          symbols = [...new Set([
            ...INSTRUMENTS.map((i) => i.key),
            ...watch.map((w) => w.ticker.toUpperCase()),
          ])];
        }
        symbols = symbols.slice(0, args.maxSymbols);
        const result = await collectYahooHistory(ctx, symbols, args.range);
        invalidate(ctx, "adjusted", "operations");
        return {
          ...result,
          symbols,
          remainingIncomplete: null,
          noteKo: "조정종가는 Yahoo chart(비공식 무료 표면)에서 수집해 Nasdaq 종가와 분리 저장합니다. 일봉은 빈 날짜만 채우며 기존 Nasdaq 일봉을 덮어쓰지 않습니다.",
        };
      },
    }),

    getAdjustedCoverage: defineAction({
      description:
        "Coverage of stored adjusted prices and corporate actions: symbols covered, row counts, date range, dividend/split event counts, and per-symbol freshness for tracked instruments. Reads stored rows only.",
      request: z.object({}),
      response: z.object({
        symbolsCovered: z.number(), adjustedRows: z.number(),
        firstDate: z.string().nullable(), lastDate: z.string().nullable(),
        dividendEvents: z.number(), splitEvents: z.number(),
        tracked: z.array(z.object({
          symbol: z.string(), rows: z.number(),
          lastDate: z.string().nullable(), dividends: z.number(),
        })),
        noteKo: z.string(),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const [totals, events, perSymbol] = await Promise.all([
          db.all<{ symbols: number; rows: number; first: string | null; last: string | null }>(sql`
            SELECT count(DISTINCT symbol) AS symbols, count(*) AS rows,
              min(date) AS first, max(date) AS last FROM adjusted_prices`),
          db.all<{ actionType: string; n: number }>(sql`
            SELECT action_type AS actionType, count(*) AS n
            FROM corporate_actions GROUP BY action_type`),
          db.all<{ symbol: string; rows: number; last: string | null }>(sql`
            SELECT symbol, count(*) AS rows, max(date) AS last
            FROM adjusted_prices GROUP BY symbol`),
        ]);
        const divBy = await db.all<{ symbol: string; n: number }>(sql`
          SELECT symbol, count(*) AS n FROM corporate_actions
          WHERE action_type = 'dividend' GROUP BY symbol`);
        const divMap = new Map(divBy.map((r) => [r.symbol, r.n]));
        const covMap = new Map(perSymbol.map((r) => [r.symbol, r]));
        const watch = await db.select().from(schema.watchlist);
        const trackedSymbols = [...new Set([
          ...INSTRUMENTS.map((i) => i.key),
          ...watch.map((w) => w.ticker.toUpperCase()),
        ])];
        return {
          symbolsCovered: Number(totals[0]?.symbols ?? 0),
          adjustedRows: Number(totals[0]?.rows ?? 0),
          firstDate: totals[0]?.first ?? null,
          lastDate: totals[0]?.last ?? null,
          dividendEvents: Number(events.find((e) => e.actionType === "dividend")?.n ?? 0),
          splitEvents: Number(events.find((e) => e.actionType === "split")?.n ?? 0),
          tracked: trackedSymbols.map((symbol) => ({
            symbol,
            rows: Number(covMap.get(symbol)?.rows ?? 0),
            lastDate: covMap.get(symbol)?.last ?? null,
            dividends: Number(divMap.get(symbol) ?? 0),
          })),
          noteKo: "총수익률은 조정종가가 실제로 수집된 종목·기간에서만 계산합니다. 수집되지 않은 구간은 합성하지 않습니다.",
        };
      },
    }),

    getTotalReturn: defineAction({
      description:
        "Price return vs dividend-adjusted total return for one symbol over a lookback window, from stored Yahoo adjusted closes and stored vendor closes on matching dates, with dividend/split events in the window and downsampled indexed series (100 at window start). Total return is null when no adjusted series is stored — never synthesized.",
      request: z.object({
        symbol: symbolSchema,
        years: z.number().int().min(1).max(10).default(5),
      }),
      response: z.object({
        symbol: z.string(),
        from: z.string().nullable(), to: z.string().nullable(),
        observations: z.number(),
        priceReturnPct: num(), totalReturnPct: num(),
        dividendContributionPct: num(),
        annPriceReturnPct: num(), annTotalReturnPct: num(),
        dividendsPaid: num(), dividendCount: z.number(),
        events: z.array(z.object({
          eventDate: z.string(), actionType: z.string(),
          amount: num(), ratio: num(),
        })),
        points: z.array(z.object({
          date: z.string(), priceIndex: num(), totalIndex: num(),
        })),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const cutoff = new Date(Date.now() - args.years * 365.25 * 86400000)
          .toISOString().slice(0, 10);
        const rows = await db.select().from(schema.adjustedPrices)
          .where(and(
            eq(schema.adjustedPrices.symbol, args.symbol),
            gte(schema.adjustedPrices.date, cutoff),
          ))
          .orderBy(schema.adjustedPrices.date);
        const events = await db.select().from(schema.corporateActions)
          .where(and(
            eq(schema.corporateActions.symbol, args.symbol),
            gte(schema.corporateActions.eventDate, cutoff),
          ))
          .orderBy(desc(schema.corporateActions.eventDate)).limit(60);
        const first = rows[0];
        const last = rows[rows.length - 1];
        const ret = first && last
          ? adjustedReturnPct(first.adjClose, last.adjClose, first.close, last.close)
          : { totalReturnPct: null, priceReturnPct: null, dividendContributionPct: null };
        const spanYears = first && last
          ? (Date.parse(last.date) - Date.parse(first.date)) / (365.25 * 86400000)
          : null;
        const ann = (pct: number | null) =>
          pct !== null && spanYears !== null && spanYears > 0.25
            ? ((1 + pct / 100) ** (1 / spanYears) - 1) * 100
            : null;
        const step = Math.max(1, Math.floor(rows.length / 260));
        const points = rows
          .filter((_, i) => i % step === 0 || i === rows.length - 1)
          .map((r) => ({
            date: r.date,
            priceIndex: first?.close && r.close
              ? (r.close / first.close) * 100 : null,
            totalIndex: first ? (r.adjClose / first.adjClose) * 100 : null,
          }));
        const divEvents = events.filter((e) => e.actionType === "dividend");
        return {
          symbol: args.symbol,
          from: first?.date ?? null,
          to: last?.date ?? null,
          observations: rows.length,
          priceReturnPct: ret.priceReturnPct,
          totalReturnPct: ret.totalReturnPct,
          dividendContributionPct: ret.dividendContributionPct,
          annPriceReturnPct: ann(ret.priceReturnPct),
          annTotalReturnPct: ann(ret.totalReturnPct),
          dividendsPaid: divEvents.length > 0
            ? divEvents.reduce((s, e) => s + (e.amount ?? 0), 0)
            : null,
          dividendCount: divEvents.length,
          events: events.map((e) => ({
            eventDate: e.eventDate, actionType: e.actionType,
            amount: e.amount, ratio: e.ratio,
          })),
          points,
          notes: rows.length === 0
            ? [`${args.symbol}의 조정종가가 아직 수집되지 않았습니다. 조정종가 수집을 실행하면 총수익률을 계산합니다. 없는 조정종가를 합성하지 않습니다.`]
            : [
                "총수익률은 배당 재투자·분할 조정이 반영된 Yahoo 조정종가 기준, 가격수익률은 같은 날짜의 비조정 종가 기준입니다.",
                "배당 기여도는 총수익률에서 가격수익률을 뺀 값으로, 재투자 시점 효과까지 포함한 차이입니다.",
                "세금·수수료는 반영하지 않습니다.",
              ],
        };
      },
    }),

    // ------------------------------------------------ SEC stream
    collectSecStream: defineAction({
      description:
        "Collects the SEC all-filer current-filings Atom stream (latest ~100 filings across all filers) with the declared contact email, tagging tickers where the CIK matches the stored universe. The same collection also rides the scheduled SEC job.",
      request: z.object({ count: z.number().int().min(10).max(100).default(100) }),
      response: z.object({
        ok: z.boolean(), fetched: z.number(), stored: z.number(),
        messageKo: z.string(),
      }),
      async handler(ctx, args) {
        const email = await deps.readContactEmail(ctx);
        if (email === deps.defaultContactEmail) {
          return {
            ok: false, fetched: 0, stored: 0,
            messageKo: "실제 SEC 연락 이메일이 입력되지 않아 수집할 수 없습니다. 출처·설정에서 입력하세요.",
          };
        }
        try {
          const result = await collectSecFilingStream(ctx, email, args.count);
          invalidate(ctx, "sec", "operations");
          return {
            ok: true, ...result,
            messageKo: `전종목 공시 스트림 ${result.stored}건을 저장했습니다.`,
          };
        } catch (error) {
          return {
            ok: false, fetched: 0, stored: 0,
            messageKo: `SEC 스트림 수집 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240),
          };
        }
      },
    }),

    getSecFilingStream: defineAction({
      description:
        "Stored SEC all-filer filing stream, newest first, optionally filtered by form type or ticker, with form-type counts. This is the latest-filings stream, not a complete archive; per-company history lives in the filings table.",
      request: z.object({
        form: z.string().trim().max(20).default(""),
        ticker: z.string().trim().max(12).default(""),
        limit: z.number().int().min(1).max(200).default(60),
      }),
      response: z.object({
        totalStored: z.number(),
        latestFetchedAt: z.string().nullable(),
        formCounts: z.array(z.object({ form: z.string(), n: z.number() })),
        items: z.array(z.object({
          id: z.number(), accessionNumber: z.string(), cik: z.string(),
          ticker: z.string().nullable(), companyName: z.string().nullable(),
          form: z.string(), filedAt: z.string().nullable(),
          acceptanceDatetime: z.string().nullable(),
          title: z.string().nullable(), indexUrl: z.string(),
        })),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const conditions = [];
        if (args.form) conditions.push(eq(schema.secFilingStream.form, args.form));
        if (args.ticker) {
          conditions.push(eq(schema.secFilingStream.ticker, args.ticker.toUpperCase()));
        }
        const [items, totals, formCounts] = await Promise.all([
          db.select().from(schema.secFilingStream)
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .orderBy(desc(schema.secFilingStream.acceptanceDatetime), desc(schema.secFilingStream.id))
            .limit(args.limit),
          db.all<{ n: number; latest: number | null }>(sql`
            SELECT count(*) AS n, max(fetched_at) AS latest FROM sec_filing_stream`),
          db.all<{ form: string; n: number }>(sql`
            SELECT form, count(*) AS n FROM sec_filing_stream
            GROUP BY form ORDER BY n DESC LIMIT 20`),
        ]);
        return {
          totalStored: Number(totals[0]?.n ?? 0),
          latestFetchedAt: totals[0]?.latest
            ? new Date(Number(totals[0].latest)).toISOString() : null,
          formCounts: formCounts.map((f) => ({ form: f.form, n: Number(f.n) })),
          items: items.map((r) => ({
            id: r.id, accessionNumber: r.accessionNumber, cik: r.cik,
            ticker: r.ticker, companyName: r.companyName, form: r.form,
            filedAt: r.filedAt, acceptanceDatetime: r.acceptanceDatetime,
            title: r.title, indexUrl: r.indexUrl,
          })),
          noteKo: "SEC 최신 공시 스트림(전 제출자)입니다. 최근 공시만 담기며 전체 아카이브가 아닙니다. 티커는 저장된 유니버스 CIK와 일치할 때만 붙입니다.",
        };
      },
    }),

    // ------------------------------------------------ quarantine queue
    syncQuarantineQueue: defineAction({
      description:
        "Recomputes screener ratio gates for active top-500 members with the same bands/checks as the screener screen and upserts caution/quarantined items into the review queue, preserving existing human review state. Items whose gate cleared are marked resolved-by-data. The gate verdict itself is never altered by a review.",
      request: z.object({}),
      response: z.object({
        scanned: z.number(), flagged: z.number(),
        quarantined: z.number(), caution: z.number(),
        resolvedByData: z.number(), asOf: z.string(),
        noteKo: z.string(),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const members = await db.select({
          symbol: schema.universeMembers.symbol,
          marketCap: schema.universeMembers.marketCap,
        }).from(schema.universeMembers)
          .where(eq(schema.universeMembers.active, true));
        const symbols = members.map((m) => m.symbol);
        const maxRow = symbols.length > 0
          ? await db.select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
              .from(schema.priceHistoryCanonical).where(inArray(schema.priceHistoryCanonical.symbol, symbols))
          : [];
        const asOf = maxRow[0]?.last ?? new Date().toISOString().slice(0, 10);
        const conceptList = [...new Set(Object.values(RATIO_CONCEPTS).flat())];
        const factRows: FactRow[] = symbols.length > 0
          ? await loadFacts(ctx, { tickers: symbols, concepts: conceptList, unit: "USD" })
          : [];
        const factsBy = new Map<string, FactRow[]>();
        for (const f of factRows) {
          const list = factsBy.get(f.ticker) ?? [];
          list.push(f);
          factsBy.set(f.ticker, list);
        }
        const now = new Date();
        const seenKeys = new Set<string>();
        let quarantined = 0;
        let caution = 0;
        const upserts: (typeof schema.quarantineReviews.$inferInsert)[] = [];
        const labels: Record<string, string> = {
          opMargin: "영업이익률", netMargin: "순이익률",
          roe: "ROE", debtRatio: "부채비율",
        };
        for (const m of members) {
          const facts = factsBy.get(m.symbol) ?? [];
          const rev = latestAnnual(facts, RATIO_CONCEPTS.revenue ?? []);
          const op = latestAnnual(facts, RATIO_CONCEPTS.operating ?? []);
          const net = latestAnnual(facts, RATIO_CONCEPTS.net ?? []);
          const assets = latestInstant(facts, RATIO_CONCEPTS.assets ?? []);
          const liab = latestInstant(facts, RATIO_CONCEPTS.liabilities ?? []);
          const equity = latestInstant(facts, RATIO_CONCEPTS.equity ?? []);
          const ratios = screenerRatios({
            revenue: rev, operating: op, net,
            assets, liabilities: liab, equity,
          });
          const gates = screenerGates({
            ...ratios,
            revenue: rev,
            revenueHistory: annualHistory(facts, RATIO_CONCEPTS.revenue ?? []),
            net, assets, liabilities: liab, equity,
            marketCap: m.marketCap, asOf,
          });
          for (const key of ["opMargin", "netMargin", "roe", "debtRatio"] as const) {
            const gate = gates[key];
            if (gate.status === "ok") continue;
            if (gate.status === "quarantined") quarantined += 1;
            else caution += 1;
            const itemKey = `screener:${m.symbol}:${key}`;
            seenKeys.add(itemKey);
            upserts.push({
              itemKey,
              symbol: m.symbol,
              metric: key,
              metricLabelKo: labels[key] ?? key,
              value: ratios[key],
              gateStatus: gate.status,
              reasonsJson: JSON.stringify(gate.reasons),
              sourceSurface: "screener",
              asOf,
              reviewState: "pending",
              note: null,
              reviewedAt: null,
              firstSeenAt: now,
              updatedAt: now,
            });
          }
        }
        // Upsert preserving reviewState/note/reviewedAt/firstSeenAt.
        for (let i = 0; i < upserts.length; i += 200) {
          await db.insert(schema.quarantineReviews)
            .values(upserts.slice(i, i + 200))
            .onConflictDoUpdate({
              target: schema.quarantineReviews.itemKey,
              set: {
                value: sql`excluded.value`,
                gateStatus: sql`excluded.gate_status`,
                reasonsJson: sql`excluded.reasons_json`,
                asOf: sql`excluded.as_of`,
                updatedAt: now,
                // A previously resolved item that flags again reopens.
                reviewState: sql`CASE WHEN ${schema.quarantineReviews.reviewState} = 'resolved-by-data' THEN 'pending' ELSE ${schema.quarantineReviews.reviewState} END`,
              },
            });
        }
        // Items no longer flagged: mark resolved-by-data (gate cleared
        // by newer data), keeping the review history.
        const existing = await db.select({
          itemKey: schema.quarantineReviews.itemKey,
          reviewState: schema.quarantineReviews.reviewState,
        }).from(schema.quarantineReviews);
        const staleKeys = existing
          .filter((r) => !seenKeys.has(r.itemKey) && r.reviewState !== "resolved-by-data")
          .map((r) => r.itemKey);
        if (staleKeys.length > 0) {
          await db.update(schema.quarantineReviews)
            .set({ reviewState: "resolved-by-data", updatedAt: now })
            .where(inArray(schema.quarantineReviews.itemKey, staleKeys));
        }
        invalidate(ctx, "quarantine");
        return {
          scanned: members.length,
          flagged: upserts.length,
          quarantined,
          caution,
          resolvedByData: staleKeys.length,
          asOf,
          noteKo: "검토 상태는 게이트 판정 옆에 사람의 처분만 기록합니다. 검토로 격리를 해제하지 않으며, 격리값은 계속 집계·순위·필터에서 제외됩니다.",
        };
      },
    }),

    getQuarantineQueue: defineAction({
      description:
        "Quarantine/caution review queue with gate verdict, reasons, raw value and human review state, filterable by state and gate status. Reviewing an item never releases the gate.",
      request: z.object({
        reviewState: z.enum(["pending", "acknowledged", "investigating", "accepted-risk", "resolved-by-data", "all"]).default("pending"),
        gateStatus: z.enum(["quarantined", "caution", "all"]).default("all"),
        limit: z.number().int().min(1).max(300).default(120),
      }),
      response: z.object({
        counts: z.array(z.object({
          reviewState: z.string(), gateStatus: z.string(), n: z.number(),
        })),
        metricBreakdown: z.array(z.object({
          gateStatus: z.string(), metric: z.string(), n: z.number(),
        })),
        items: z.array(z.object({
          itemKey: z.string(), symbol: z.string(), metric: z.string(),
          metricLabelKo: z.string(), value: num(), gateStatus: z.string(),
          reasons: z.array(z.string()), sourceSurface: z.string(),
          asOf: z.string().nullable(), reviewState: z.string(),
          note: z.string().nullable(), reviewedAt: z.string().nullable(),
          firstSeenAt: z.string(), updatedAt: z.string(),
        })),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const conditions = [];
        if (args.reviewState !== "all") {
          conditions.push(eq(schema.quarantineReviews.reviewState, args.reviewState));
        }
        if (args.gateStatus !== "all") {
          conditions.push(eq(schema.quarantineReviews.gateStatus, args.gateStatus));
        }
        const [items, counts, metricBreakdown] = await Promise.all([
          db.select().from(schema.quarantineReviews)
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .orderBy(
              sql`CASE gate_status WHEN 'quarantined' THEN 0 ELSE 1 END`,
              desc(schema.quarantineReviews.updatedAt),
            )
            .limit(args.limit),
          db.all<{ reviewState: string; gateStatus: string; n: number }>(sql`
            SELECT review_state AS reviewState, gate_status AS gateStatus,
              count(*) AS n FROM quarantine_reviews
            GROUP BY review_state, gate_status`),
          db.all<{ gateStatus: string; metric: string; n: number }>(sql`
            SELECT gate_status AS gateStatus, metric, count(*) AS n
            FROM quarantine_reviews
            WHERE review_state != 'resolved-by-data'
            GROUP BY gate_status, metric
            ORDER BY gate_status, n DESC`),
        ]);
        return {
          counts: counts.map((c) => ({ ...c, n: Number(c.n) })),
          metricBreakdown: metricBreakdown.map((c) => ({ ...c, n: Number(c.n) })),
          items: items.map((r) => ({
            itemKey: r.itemKey, symbol: r.symbol, metric: r.metric,
            metricLabelKo: r.metricLabelKo, value: r.value,
            gateStatus: r.gateStatus,
            reasons: (() => {
              try {
                const parsed: unknown = JSON.parse(r.reasonsJson);
                return Array.isArray(parsed)
                  ? parsed.filter((x): x is string => typeof x === "string") : [];
              } catch { return []; }
            })(),
            sourceSurface: r.sourceSurface, asOf: r.asOf,
            reviewState: r.reviewState, note: r.note,
            reviewedAt: r.reviewedAt?.toISOString() ?? null,
            firstSeenAt: r.firstSeenAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
          })),
          noteKo: "검토 완료로 표시해도 게이트 판정은 바뀌지 않습니다. 격리값은 집계·순위·필터에서 계속 제외되며, 원값과 사유는 그대로 표시됩니다.",
        };
      },
    }),

    setQuarantineReview: defineAction({
      description:
        "Records a human disposition (acknowledged/investigating/accepted-risk/pending) and note on a quarantine queue item. This never releases or alters the plausibility gate verdict.",
      request: z.object({
        itemKey: z.string().trim().min(1).max(120),
        reviewState: z.enum(["pending", "acknowledged", "investigating", "accepted-risk"]),
        note: z.string().trim().max(1000).default(""),
      }),
      response: z.object({ ok: z.boolean(), messageKo: z.string() }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.quarantineReviews)
          .where(eq(schema.quarantineReviews.itemKey, args.itemKey)).limit(1);
        if (!rows[0]) return { ok: false, messageKo: "검토 항목을 찾지 못했습니다." };
        await db.update(schema.quarantineReviews).set({
          reviewState: args.reviewState,
          note: args.note || null,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(schema.quarantineReviews.itemKey, args.itemKey));
        invalidate(ctx, "quarantine");
        return {
          ok: true,
          messageKo: "검토 처분을 기록했습니다. 게이트 판정은 변경되지 않았습니다.",
        };
      },
    }),
    setQuarantineReviewBulk: defineAction({
      description:
        "Records the same human disposition and note on up to 200 selected quarantine queue items at once (explicit user selection in the review queue UI). This never releases or alters the plausibility gate verdicts.",
      request: z.object({
        itemKeys: z.array(z.string().trim().min(1).max(120)).min(1).max(200),
        reviewState: z.enum(["pending", "acknowledged", "investigating", "accepted-risk"]),
        note: z.string().trim().max(1000).default(""),
      }),
      response: z.object({
        ok: z.boolean(), updated: z.number(), messageKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const keys = [...new Set(args.itemKeys)];
        const existing = await db.select({ itemKey: schema.quarantineReviews.itemKey })
          .from(schema.quarantineReviews)
          .where(inArray(schema.quarantineReviews.itemKey, keys));
        if (existing.length === 0) {
          return { ok: false, updated: 0, messageKo: "검토 항목을 찾지 못했습니다." };
        }
        const now = new Date();
        await db.update(schema.quarantineReviews).set({
          reviewState: args.reviewState,
          // Keep each item's own note when no bulk note is given.
          ...(args.note ? { note: args.note } : {}),
          reviewedAt: now,
          updatedAt: now,
        }).where(inArray(
          schema.quarantineReviews.itemKey,
          existing.map((r) => r.itemKey),
        ));
        invalidate(ctx, "quarantine");
        return {
          ok: true,
          updated: existing.length,
          messageKo: `${existing.length}건에 검토 처분을 기록했습니다. 게이트 판정은 변경되지 않았습니다.`,
        };
      },
    }),
    // ------------------------------------------------ portfolio ledger
    addPortfolioTransaction: defineAction({
      description:
        "Adds one entry to the user's real portfolio ledger (buy/sell/dividend/fee/deposit/withdrawal/interest/tax). Cash impact is derived from quantity x price and fees for trades when not given explicitly. Holdings and cash are always derived from this ledger, never stored separately.",
      request: z.object({
        tradeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        symbol: z.string().trim().max(12).default(""),
        kind: z.enum(["buy", "sell", "dividend", "fee", "deposit", "withdrawal", "interest", "tax"]),
        quantity: z.number().min(0).max(1e9).nullable().default(null),
        price: z.number().min(0).max(1e7).nullable().default(null),
        amountUsd: z.number().min(-1e12).max(1e12).nullable().default(null),
        feeUsd: z.number().min(0).max(1e9).default(0),
        fxRate: z.number().min(1).max(100000).nullable().default(null),
        note: z.string().trim().max(500).default(""),
      }),
      response: z.object({
        ok: z.boolean(), id: z.number().nullable(), messageKo: z.string(),
      }),
      async handler(ctx, args) {
        const symbol = args.symbol.toUpperCase() || null;
        const needsSymbol = ["buy", "sell", "dividend"].includes(args.kind);
        if (needsSymbol && !symbol) {
          return { ok: false, id: null, messageKo: "매수·매도·배당에는 종목 코드가 필요합니다." };
        }
        let amount = args.amountUsd;
        if (amount === null) {
          if ((args.kind === "buy" || args.kind === "sell")
            && args.quantity !== null && args.price !== null) {
            amount = args.kind === "buy"
              ? -(args.quantity * args.price) - args.feeUsd
              : args.quantity * args.price - args.feeUsd;
          } else {
            return {
              ok: false, id: null,
              messageKo: "현금 영향액(USD)을 입력하거나, 매수·매도는 수량과 가격을 모두 입력하세요.",
            };
          }
        }
        const inserted = await ctx.db<typeof schema>()
          .insert(schema.portfolioTransactions)
          .values({
            tradeDate: args.tradeDate,
            symbol,
            kind: args.kind,
            quantity: args.quantity,
            price: args.price,
            amountUsd: amount,
            feeUsd: args.feeUsd,
            fxRate: args.fxRate,
            note: args.note || null,
            createdAt: new Date(),
          })
          .returning({ id: schema.portfolioTransactions.id });
        invalidate(ctx, "portfolio");
        return {
          ok: true, id: inserted[0]?.id ?? null,
          messageKo: "거래 원장에 기록했습니다.",
        };
      },
    }),

    deletePortfolioTransaction: defineAction({
      description:
        "Deletes one portfolio ledger entry by id. Destructive: requires confirm=true; an optional idempotencyKey makes retries replay the first result.",
      request: z.object({
        id: z.number().int().positive(),
        confirm: z.boolean().default(false),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        ok: z.boolean(), messageKo: z.string(), duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
        if (!args.confirm) {
          return { ok: false, messageKo: "원장 항목 삭제는 되돌릴 수 없습니다. confirm=true로 다시 호출하세요." };
        }
        return withIdempotency(ctx, {
          action: "deletePortfolioTransaction", key: args.idempotencyKey,
          payload: { id: args.id },
        }, async () => {
          await ctx.db<typeof schema>().delete(schema.portfolioTransactions)
            .where(eq(schema.portfolioTransactions.id, args.id));
          invalidate(ctx, "portfolio");
          return { ok: true, messageKo: "원장 항목을 삭제했습니다." };
        });
      },
    }),

    setPortfolioTargets: defineAction({
      description:
        "Saves target weights (percent of total equity including cash) used for the rebalance trade list. The remainder to 100% is the cash target.",
      request: z.object({
        targets: z.array(z.object({
          symbol: symbolSchema,
          weightPct: z.number().min(0).max(100),
        })).max(60),
      }),
      response: z.object({ ok: z.boolean(), messageKo: z.string() }),
      async handler(ctx, args) {
        const total = args.targets.reduce((sum, t) => sum + t.weightPct, 0);
        if (total > 100.0001) {
          return { ok: false, messageKo: `목표 비중 합계가 ${total.toFixed(1)}%로 100%를 넘습니다.` };
        }
        await writeSetting(ctx, "portfolio_targets_v1", JSON.stringify(args.targets));
        invalidate(ctx, "portfolio");
        return { ok: true, messageKo: "목표 비중을 저장했습니다." };
      },
    }),

    getPortfolioLedger: defineAction({
      description:
        "Derives real holdings, cash, realized/unrealized P&L, dividends and fees from the user's transaction ledger (average-cost method), values them at the latest stored closes in USD and KRW (FRED DEXKOUS), and builds the rebalance trade list toward saved target weights. Empty ledger returns an honest empty state.",
      request: z.object({
        wholeShares: z.boolean().default(true),
      }),
      response: z.object({
        transactionCount: z.number(),
        cashUsd: z.number(), equityUsd: num(), equityKrw: num(),
        fxRate: num(), fxDate: z.string().nullable(),
        netContributionsUsd: z.number(),
        realizedPnlUsd: z.number(), unrealizedPnlUsd: num(),
        dividendsUsd: z.number(), feesUsd: z.number(),
        holdings: z.array(z.object({
          symbol: z.string(), shares: z.number(), avgCost: num(),
          lastClose: num(), lastDate: z.string().nullable(),
          valueUsd: num(), valueKrw: num(), weightPct: num(),
          unrealizedPnlUsd: num(), unrealizedPnlPct: num(),
          dividendsUsd: z.number(), realizedPnlUsd: z.number(),
        })),
        targets: z.array(z.object({ symbol: z.string(), weightPct: z.number() })),
        cashTargetPct: z.number(),
        rebalance: z.object({
          trades: z.array(z.object({
            symbol: z.string(), price: num(),
            currentShares: z.number(), targetShares: num(),
            tradeShares: num(), tradeValueUsd: num(),
            currentWeightPct: num(), targetWeightPct: z.number(),
            noteKo: z.string().nullable(),
          })),
          residualCashUsd: num(), turnoverPct: num(),
        }),
        transactions: z.array(z.object({
          id: z.number(), tradeDate: z.string(), symbol: z.string().nullable(),
          kind: z.string(), quantity: num(), price: num(),
          amountUsd: z.number(), feeUsd: z.number(), fxRate: num(),
          note: z.string().nullable(),
        })),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const txs = await db.select().from(schema.portfolioTransactions)
          .orderBy(schema.portfolioTransactions.tradeDate, schema.portfolioTransactions.id);
        interface Position {
          shares: number; avgCost: number | null;
          dividends: number; realized: number;
        }
        const positions = new Map<string, Position>();
        let cash = 0;
        let netContributions = 0;
        let realizedTotal = 0;
        let dividendsTotal = 0;
        let feesTotal = 0;
        for (const tx of txs) {
          cash += tx.amountUsd;
          feesTotal += tx.feeUsd;
          if (tx.kind === "deposit") netContributions += tx.amountUsd;
          if (tx.kind === "withdrawal") netContributions += tx.amountUsd;
          if (!tx.symbol) continue;
          const pos = positions.get(tx.symbol)
            ?? { shares: 0, avgCost: null, dividends: 0, realized: 0 };
          if (tx.kind === "buy" && tx.quantity !== null && tx.price !== null) {
            const newShares = pos.shares + tx.quantity;
            pos.avgCost = newShares > 0
              ? (((pos.avgCost ?? 0) * pos.shares) + tx.price * tx.quantity) / newShares
              : tx.price;
            pos.shares = newShares;
          } else if (tx.kind === "sell" && tx.quantity !== null && tx.price !== null) {
            const sold = Math.min(tx.quantity, Math.max(pos.shares, 0));
            if (pos.avgCost !== null) {
              const pnl = (tx.price - pos.avgCost) * sold;
              pos.realized += pnl;
              realizedTotal += pnl;
            }
            pos.shares -= tx.quantity;
            if (Math.abs(pos.shares) < 1e-9) {
              pos.shares = 0;
              pos.avgCost = null;
            }
          } else if (tx.kind === "dividend") {
            pos.dividends += tx.amountUsd;
            dividendsTotal += tx.amountUsd;
          }
          positions.set(tx.symbol, pos);
        }
        const heldSymbols = [...positions.entries()]
          .filter(([, p]) => Math.abs(p.shares) > 1e-9)
          .map(([s]) => s);
        const closes = await latestCloses(ctx, heldSymbols);
        const fx = await latestIndicator(ctx, "fred:DEXKOUS");
        const fxRate = fx?.value ?? null;
        let holdingsValue = 0;
        let unrealizedTotal: number | null = 0;
        const holdingRows = heldSymbols.map((symbol) => {
          const pos = positions.get(symbol) as Position;
          const close = closes.get(symbol) ?? null;
          const value = close ? pos.shares * close.close : null;
          if (value !== null) holdingsValue += value;
          const unrealized = value !== null && pos.avgCost !== null
            ? value - pos.avgCost * pos.shares : null;
          if (unrealized === null) unrealizedTotal = null;
          else if (unrealizedTotal !== null) unrealizedTotal += unrealized;
          return {
            symbol,
            shares: pos.shares,
            avgCost: pos.avgCost,
            lastClose: close?.close ?? null,
            lastDate: close?.date ?? null,
            valueUsd: value,
            valueKrw: value !== null && fxRate !== null ? value * fxRate : null,
            weightPct: null as number | null,
            unrealizedPnlUsd: unrealized,
            unrealizedPnlPct: unrealized !== null && pos.avgCost !== null
              && pos.avgCost > 0 && pos.shares !== 0
              ? (unrealized / Math.abs(pos.avgCost * pos.shares)) * 100 : null,
            dividendsUsd: pos.dividends,
            realizedPnlUsd: pos.realized,
          };
        });
        const equity = txs.length > 0 ? cash + holdingsValue : null;
        for (const row of holdingRows) {
          row.weightPct = equity !== null && equity !== 0 && row.valueUsd !== null
            ? (row.valueUsd / equity) * 100 : null;
        }
        holdingRows.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
        const targetsRaw = await readSetting(ctx, "portfolio_targets_v1");
        let targets: { symbol: string; weightPct: number }[] = [];
        try {
          const parsed: unknown = targetsRaw ? JSON.parse(targetsRaw) : [];
          if (Array.isArray(parsed)) {
            targets = parsed.filter(
              (t): t is { symbol: string; weightPct: number } =>
                typeof t === "object" && t !== null
                && typeof (t as { symbol?: unknown }).symbol === "string"
                && typeof (t as { weightPct?: unknown }).weightPct === "number",
            );
          }
        } catch { targets = []; }
        const targetSymbols = targets.map((t) => t.symbol);
        const targetCloses = await latestCloses(
          ctx, [...new Set([...heldSymbols, ...targetSymbols])],
        );
        const rebalance = rebalanceTrades({
          holdings: [...new Set([...heldSymbols, ...targetSymbols])].map((symbol) => ({
            symbol,
            shares: positions.get(symbol)?.shares ?? 0,
            price: targetCloses.get(symbol)?.close ?? null,
          })),
          cashUsd: cash,
          targets: targets.map((t) => ({
            symbol: t.symbol,
            weight: t.weightPct / 100,
          })),
          wholeShares: args.wholeShares,
        });
        return {
          transactionCount: txs.length,
          cashUsd: cash,
          equityUsd: equity,
          equityKrw: equity !== null && fxRate !== null ? equity * fxRate : null,
          fxRate,
          fxDate: fx?.periodDate ?? null,
          netContributionsUsd: netContributions,
          realizedPnlUsd: realizedTotal,
          unrealizedPnlUsd: unrealizedTotal,
          dividendsUsd: dividendsTotal,
          feesUsd: feesTotal,
          holdings: holdingRows,
          targets,
          cashTargetPct: Math.max(
            0, 100 - targets.reduce((sum, t) => sum + t.weightPct, 0),
          ),
          rebalance: {
            trades: rebalance.trades.map((t) => ({
              ...t,
              noteKo: t.price === null
                ? "저장 종가가 없어 거래 수량을 계산할 수 없습니다."
                : null,
            })),
            residualCashUsd: rebalance.residualCashUsd,
            turnoverPct: rebalance.turnoverPct,
          },
          transactions: [...txs].reverse().slice(0, 200).map((tx) => ({
            id: tx.id, tradeDate: tx.tradeDate, symbol: tx.symbol,
            kind: tx.kind, quantity: tx.quantity, price: tx.price,
            amountUsd: tx.amountUsd, feeUsd: tx.feeUsd,
            fxRate: tx.fxRate, note: tx.note,
          })),
          notes: txs.length === 0
            ? ["거래 원장이 비어 있습니다. 입금과 매수를 기록하면 보유·현금·손익이 원장에서 파생됩니다. 계좌 연동은 없습니다."]
            : [
                "보유·현금은 거래 원장에서 파생한 값입니다. 평균단가는 이동평균법이며 실현손익은 매도 시점에 확정합니다.",
                `평가액은 종목별 마지막 저장 종가 기준입니다. 원화 환산은 FRED DEXKOUS${fx ? ` (${fx.periodDate} ${fx.value.toLocaleString("ko-KR")}원)` : " (저장값 없음)"} 기준이며 거래 당시 환율과 다를 수 있습니다.`,
                cash < 0
                  ? "현금이 음수입니다. 입금 기록 없이 매수만 입력했거나 증거금 거래일 수 있습니다."
                  : "리밸런싱 목록은 목표 비중 대비 기계적 계산이며 주문이 아닙니다. 수수료·세금·호가 단위는 반영하지 않습니다.",
              ],
        };
      },
    }),

    // ------------------------------------------------ policy / liquidity
    collectAuctionResults: defineAction({
      description:
        "Collects Treasury auction results (high yield/discount rate, bid-to-cover, indirect/direct/dealer allotments) from the official TreasuryDirect auctioned-securities API (recent results) merged with FiscalData history; null result fields never overwrite stored values.",
      request: z.object({}),
      response: z.object({
        ok: z.boolean(), fetched: z.number(), stored: z.number(),
        latestAuctionDate: z.string().nullable(),
        messageKo: z.string(),
      }),
      async handler(ctx) {
        try {
          const result = await collectTreasuryAuctionResults(ctx, 500);
          invalidate(ctx, "consensus", "calendar", "operations");
          return {
            ok: true, ...result,
            messageKo: `국채 입찰 결과 ${result.stored}건을 저장했습니다 (최신 입찰 ${result.latestAuctionDate ?? "없음"}).`,
          };
        } catch (error) {
          return {
            ok: false, fetched: 0, stored: 0, latestAuctionDate: null,
            messageKo: `입찰 결과 수집 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240),
          };
        }
      },
    }),

    getPolicyLiquidity: defineAction({
      description:
        "Policy and liquidity panel from stored official series: effective fed funds rate, Treasury curve spreads versus the policy rate (a market-pricing proxy, explicitly not a futures-implied path — CME futures are unreachable from this environment), breakeven inflation, Fed balance sheet, ON RRP, reserves, NFCI and credit spreads with 1m/3m changes, recent Treasury auction results with bid-to-cover and allotment shares, and an earnings/macro surprise summary from stored consensus versus actuals. Missing inputs stay null.",
      request: z.object({}),
      response: z.object({
        policyRate: z.object({
          value: num(), date: z.string().nullable(),
          curveSpreads: z.array(z.object({
            labelKo: z.string(), yieldPct: num(), spreadPp: num(),
            date: z.string().nullable(),
          })),
          noteKo: z.string(),
        }),
        liquidity: z.array(z.object({
          seriesPk: z.string(), labelKo: z.string(), unitKo: z.string(),
          value: num(), date: z.string().nullable(),
          change1m: num(), change3m: num(), percentile: num(),
          sampleFrom: z.string().nullable(), sampleCount: z.number(),
        })),
        auctions: z.array(z.object({
          cusip: z.string(), auctionDate: z.string(),
          securityType: z.string().nullable(), securityTerm: z.string().nullable(),
          offeringAmount: num(), highYield: num(), highDiscountRate: num(),
          bidToCover: num(), indirectSharePct: num(), directSharePct: num(),
          dealerSharePct: num(),
        })),
        auctionCount: z.number(),
        surprises: z.array(z.object({
          symbol: z.string(), reportDate: z.string(),
          epsEstimate: num(), epsActual: num(), surprise: num(),
          surprisePct: num(), zScore: num(),
        })),
        surpriseNoteKo: z.string(),
        notes: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const seriesDefs: [string, string, string][] = [
          ["fred:WALCL", "연준 총자산", "백만 달러"],
          ["fred:RRPONTSYD", "역레포 잔액 (ON RRP)", "십억 달러"],
          ["fred:WRESBAL", "준비금 잔액", "백만 달러"],
          ["fred:NFCI", "금융여건지수 NFCI", "지수"],
          ["fred:BAMLH0A0HYM2", "하이일드 OAS", "%p"],
          ["fred:BAMLC0A0CM", "투자등급 OAS", "%p"],
          ["fred:T10YIE", "10년 기대인플레이션", "%"],
          ["fred:DFII10", "10년 실질수익률", "%"],
          ["fred:DTWEXBGS", "달러지수 (광의)", "지수"],
          ["fred:VIXCLS", "VIX", "지수"],
        ];
        const loadSeries = async (pk: string) => {
          const rows = await db.select({
            value: schema.indicatorObservations.value,
            periodDate: schema.indicatorObservations.periodDate,
          }).from(schema.indicatorObservations)
            .where(eq(schema.indicatorObservations.seriesPk, pk))
            .orderBy(schema.indicatorObservations.periodDate);
          return rows;
        };
        const dff = await latestIndicator(ctx, "fred:DFF");
        const curveDefs: [string, string][] = [
          ["fred:DGS3MO", "3개월"], ["fred:DGS2", "2년"],
          ["fred:DGS5", "5년"], ["fred:DGS10", "10년"],
        ];
        const curveSpreads = await Promise.all(curveDefs.map(async ([pk, labelKo]) => {
          const latest = await latestIndicator(ctx, pk);
          return {
            labelKo,
            yieldPct: latest?.value ?? null,
            spreadPp: latest && dff ? latest.value - dff.value : null,
            date: latest?.periodDate ?? null,
          };
        }));
        const liquidity = await Promise.all(seriesDefs.map(async ([pk, labelKo, unitKo]) => {
          const rows = await loadSeries(pk);
          const last = rows[rows.length - 1] ?? null;
          const atOrBefore = (daysAgo: number) => {
            if (!last) return null;
            const target = new Date(
              Date.parse(last.periodDate) - daysAgo * 86400000,
            ).toISOString().slice(0, 10);
            const candidates = rows.filter((r) => r.periodDate <= target);
            return candidates[candidates.length - 1]?.value ?? null;
          };
          const v1 = atOrBefore(30);
          const v3 = atOrBefore(91);
          const percentile = last && rows.length >= 20
            ? (rows.filter((r) => r.value <= last.value).length / rows.length) * 100
            : null;
          return {
            seriesPk: pk, labelKo, unitKo,
            value: last?.value ?? null,
            date: last?.periodDate ?? null,
            change1m: last && v1 !== null ? last.value - v1 : null,
            change3m: last && v3 !== null ? last.value - v3 : null,
            percentile,
            sampleFrom: rows[0]?.periodDate ?? null,
            sampleCount: rows.length,
          };
        }));
        const auctionRows = await db.select().from(schema.treasuryAuctions)
          .orderBy(desc(schema.treasuryAuctions.auctionDate)).limit(40);
        const auctionTotal = await db.all<{ n: number }>(sql`
          SELECT count(*) AS n FROM treasury_auctions`);
        const share = (part: number | null, total: number | null) =>
          part !== null && total !== null && total > 0 ? (part / total) * 100 : null;
        // Earnings surprises from the latest consensus revision per
        // report (history rows must not double-count a report).
        const snaps = await latestConsensus(db, "", 400);
        const surprisesBySymbol = new Map<string, number[]>();
        for (const s of snaps) {
          if (s.epsEstimate !== null && s.epsActual !== null) {
            const list = surprisesBySymbol.get(s.symbol) ?? [];
            list.push(s.epsActual - s.epsEstimate);
            surprisesBySymbol.set(s.symbol, list);
          }
        }
        const surprises = snaps
          .filter((s) => s.epsEstimate !== null && s.epsActual !== null)
          .slice(0, 30)
          .map((s) => {
            const surprise = (s.epsActual as number) - (s.epsEstimate as number);
            const past = (surprisesBySymbol.get(s.symbol) ?? [])
              .filter((v) => v !== surprise);
            return {
              symbol: s.symbol,
              reportDate: s.reportDate ?? s.period,
              epsEstimate: s.epsEstimate,
              epsActual: s.epsActual,
              surprise,
              surprisePct: s.epsEstimate !== 0
                ? (surprise / Math.abs(s.epsEstimate as number)) * 100 : null,
              zScore: surpriseZScore(s.epsActual as number, s.epsEstimate as number, past),
            };
          });
        return {
          policyRate: {
            value: dff?.value ?? null,
            date: dff?.periodDate ?? null,
            curveSpreads,
            noteKo: "선물 내재 정책경로는 이 실행 환경에서 CME 선물 시세에 닿지 못해 만들지 않습니다. 위 스프레드는 국채 수익률과 실효 정책금리의 차이로, 시장이 가격에 반영한 경로의 대리 지표일 뿐 선물 내재 확률이 아닙니다.",
          },
          liquidity,
          auctions: auctionRows.map((a) => ({
            cusip: a.cusip, auctionDate: a.auctionDate,
            securityType: a.securityType, securityTerm: a.securityTerm,
            offeringAmount: a.offeringAmount, highYield: a.highYield,
            highDiscountRate: a.highDiscountRate, bidToCover: a.bidToCover,
            indirectSharePct: share(a.indirectAccepted, a.totalAccepted),
            directSharePct: share(a.directAccepted, a.totalAccepted),
            dealerSharePct: share(a.dealerAccepted, a.totalAccepted),
          })),
          auctionCount: Number(auctionTotal[0]?.n ?? 0),
          surprises,
          surpriseNoteKo: surprises.length === 0
            ? "저장된 컨센서스 대비 실제치 쌍이 아직 없습니다. 컨센서스 동기화를 실행하고 실적 발표가 지나면 서프라이즈가 쌓입니다. 표본이 부족한 종목은 z점수를 만들지 않습니다."
            : "서프라이즈는 Finnhub EPS 예상(비GAAP 컨센서스)과 실제치의 차이입니다. z점수는 같은 종목 과거 서프라이즈 표준편차로 표준화하며 표본 4개 미만이면 비웁니다.",
          notes: [
            "입찰 테일(발행 전 거래 수익률과의 차이)은 공식 FiscalData에 발행 전 수익률이 없어 계산하지 않습니다.",
            "간접 입찰 비중은 외국인 수요의 대리 지표로 쓰이지만, 간접 입찰자가 곧 외국인은 아닙니다.",
            "유동성 백분위는 저장된 전체 이력 기준이며 표본 시작일을 함께 표시합니다.",
          ],
        };
      },
    }),
    // ------------------------------------------------ news ticker tags
    tagNewsTickers: defineAction({
      description:
        "Deterministically tags stored news events with tickers using the Korean title/summary/analysis fields, original source titles, and stored claims. Explicit market notation ($NVDA, (NVDA), NASDAQ: NVDA), unambiguous standalone tickers, unique distinctive company-name phrases, and curated Korean aliases match with recorded evidence; single-letter and ordinary-word tickers and macro acronyms never auto-tag from bare uppercase text. Manual tags are preserved and user-rejected tags stay rejected across retagging. No model inference and no guessed associations.",
      request: z.object({
        limit: z.number().int().min(10).max(1000).default(600),
      }),
      response: z.object({
        scanned: z.number(), taggedEvents: z.number(), tags: z.number(),
        totalEvents: z.number(), coveragePct: num(),
        rejectedSkipped: z.number(), noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const [events, members, watch, reviews] = await Promise.all([
          db.select().from(schema.newsEvents)
            .orderBy(desc(schema.newsEvents.updatedAt)).limit(args.limit),
          db.select({
            symbol: schema.universeMembers.symbol,
            name: schema.universeMembers.name,
          }).from(schema.universeMembers)
            .where(sql`${schema.universeMembers.listed} = 1
              AND ${schema.universeMembers.securityType} IN ('common', 'adr')`),
          db.select().from(schema.watchlist),
          db.select().from(schema.newsTickerTagReviews),
        ]);
        const eventIds = events.map((e) => e.id);
        const [sources, claims] = eventIds.length > 0
          ? await Promise.all([
              db.select().from(schema.newsSources)
                .where(inArray(schema.newsSources.eventId, eventIds)),
              db.select().from(schema.newsClaims)
                .where(inArray(schema.newsClaims.eventId, eventIds)),
            ])
          : [[], []];
        const extraTextByEvent = new Map<number, string[]>();
        for (const row of sources) {
          if (!row.title) continue;
          const list = extraTextByEvent.get(row.eventId) ?? [];
          list.push(row.title);
          extraTextByEvent.set(row.eventId, list);
        }
        for (const row of claims) {
          const list = extraTextByEvent.get(row.eventId) ?? [];
          list.push(row.claim);
          extraTextByEvent.set(row.eventId, list);
        }
        const rejected = new Set(
          reviews.filter((r) => r.decision === "rejected")
            .map((r) => `${r.eventId}|${r.ticker}`),
        );
        const candidates = new Map<string, string>();
        for (const m of members) candidates.set(m.symbol, m.name);
        for (const w of watch) {
          if (!candidates.has(w.ticker.toUpperCase())) {
            candidates.set(w.ticker.toUpperCase(), w.ticker.toUpperCase());
          }
        }
        for (const inst of INSTRUMENTS) {
          if (!candidates.has(inst.key)) candidates.set(inst.key, inst.key);
        }
        // A name phrase may auto-tag only when it maps to exactly one
        // candidate; shared heads (sister classes, same-name issuers)
        // stay untagged rather than guessing.
        const phraseOwners = new Map<string, Set<string>>();
        const phrasesBySymbol = new Map<string, string[]>();
        for (const [symbol, name] of candidates) {
          const phrases = distinctiveNamePhrases(name);
          phrasesBySymbol.set(symbol, phrases);
          for (const phrase of phrases) {
            const key = phrase.toLowerCase();
            const owners = phraseOwners.get(key) ?? new Set<string>();
            owners.add(symbol);
            phraseOwners.set(key, owners);
          }
        }
        const uniquePhrases: { symbol: string; phrase: string; re: RegExp }[] = [];
        for (const [symbol, phrases] of phrasesBySymbol) {
          for (const phrase of phrases) {
            if ((phraseOwners.get(phrase.toLowerCase())?.size ?? 0) !== 1) continue;
            if (GENERIC_NAME_HEADS.has(phrase.toLowerCase())) continue;
            uniquePhrases.push({
              symbol,
              phrase,
              re: new RegExp(
                `(^|[^A-Za-z0-9])${escapeRegExp(phrase)}([^A-Za-z0-9]|$)`, "i",
              ),
            });
          }
        }
        const now = new Date();
        const rows: (typeof schema.newsTickerTags.$inferInsert)[] = [];
        const taggedEventIds = new Set<number>();
        let rejectedSkipped = 0;
        for (const ev of events) {
          const text = [
            ev.titleKo, ev.summaryKo, ev.whatChanged ?? "",
            ev.whyItMatters ?? "", ev.marketReaction ?? "",
            ev.watchNext ?? "",
            ...(extraTextByEvent.get(ev.id) ?? []),
          ].join(" \n ");
          const found = new Map<string, { confidence: number; evidence: string }>();
          const add = (symbol: string, confidence: number, evidence: string) => {
            const prev = found.get(symbol);
            if (!prev || confidence > prev.confidence) {
              found.set(symbol, { confidence, evidence });
            }
          };
          // Explicit market notation is unambiguous even for
          // single-letter / ordinary-word tickers.
          for (const match of text.matchAll(
            /\$([A-Z][A-Z0-9.\/-]{0,11})|\(([A-Z][A-Z0-9.\/-]{0,11})\)|\b(?:NASDAQ|NYSE|AMEX)\s*:\s*([A-Z][A-Z0-9.\/-]{0,11})/g,
          )) {
            const symbol = (match[1] ?? match[2] ?? match[3] ?? "")
              .replace("/", ".");
            const parenthesized = match[2] !== undefined;
            if (candidates.has(symbol)
              && (!parenthesized
                || (symbol.length >= 3 && !GENERIC_TICKER_WORDS.has(symbol)))) {
              add(symbol, 0.98, `명시 표기 "${match[0]}"`);
            }
          }
          // Bare standalone tickers: length >= 3, not an ordinary
          // English word, institution, or macro acronym. Two-letter
          // tickers need explicit notation or a name/alias match.
          for (const match of text.matchAll(
            /(^|[^A-Za-z0-9.])([A-Z][A-Z0-9]{1,5}(?:\.[A-Z])?)(?![A-Za-z0-9.])/g,
          )) {
            const symbol = match[2] ?? "";
            if (symbol.length < 3 || !candidates.has(symbol)) continue;
            if (GENERIC_TICKER_WORDS.has(symbol)) continue;
            add(symbol, 0.9, `티커 ${symbol} 명시`);
          }
          for (const { symbol, phrase, re } of uniquePhrases) {
            if ((found.get(symbol)?.confidence ?? 0) >= 0.9) continue;
            if (re.test(text)) {
              add(symbol, phrase.includes(" ") ? 0.88 : 0.78,
                `회사명 "${phrase}" 일치`);
            }
          }
          for (const [symbol, aliases] of Object.entries(KOREAN_TICKER_ALIASES)) {
            if (!candidates.has(symbol)) continue;
            for (const alias of aliases) {
              if (text.includes(alias)) {
                add(symbol, 0.85, `한국어 표기 "${alias}" 일치`);
                break;
              }
            }
          }
          for (const [ticker, meta] of found) {
            if (rejected.has(`${ev.id}|${ticker}`)) {
              rejectedSkipped += 1;
              continue;
            }
            taggedEventIds.add(ev.id);
            rows.push({
              eventId: ev.id, ticker, source: "auto",
              confidence: meta.confidence, evidence: meta.evidence,
              createdAt: now,
            });
          }
        }
        // Replace auto tags for scanned events only; manual tags and
        // rejection records stay.
        if (eventIds.length > 0) {
          await db.delete(schema.newsTickerTags).where(and(
            inArray(schema.newsTickerTags.eventId, eventIds),
            eq(schema.newsTickerTags.source, "auto"),
          ));
        }
        for (let i = 0; i < rows.length; i += 200) {
          await db.insert(schema.newsTickerTags)
            .values(rows.slice(i, i + 200)).onConflictDoNothing();
        }
        const totals = await db.all<{
          total: number; tagged: number;
        }>(sql`
          SELECT (SELECT count(*) FROM news_events) AS total,
            (SELECT count(DISTINCT event_id) FROM news_ticker_tags) AS tagged`);
        const totalEvents = Number(totals[0]?.total ?? 0);
        const taggedTotal = Number(totals[0]?.tagged ?? 0);
        invalidate(ctx, "news");
        return {
          scanned: events.length,
          taggedEvents: taggedEventIds.size,
          tags: rows.length,
          totalEvents,
          coveragePct: totalEvents > 0
            ? (taggedTotal / totalEvents) * 100 : null,
          rejectedSkipped,
          noteKo: "원문 제목과 저장 주장까지 검사하되, 단일 문자·일반 단어 티커와 거시 약어는 명시 표기나 회사명 동반 없이는 붙이지 않습니다. 삭제한 태그는 재태깅에서 되살아나지 않습니다.",
        };
      },
    }),
    setNewsTickerTag: defineAction({
      description: "Adds or removes a manual ticker tag on a news event and records the review decision: confirmed tags stay manual, rejected tags are excluded from future auto-retagging.",
      request: z.object({
        eventId: z.number().int().positive(),
        ticker: symbolSchema,
        present: z.boolean(),
      }),
      response: z.object({ ok: z.boolean(), messageKo: z.string() }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const now = new Date();
        await db.insert(schema.newsTickerTagReviews).values({
          eventId: args.eventId,
          ticker: args.ticker,
          decision: args.present ? "confirmed" : "rejected",
          reviewedAt: now,
        }).onConflictDoUpdate({
          target: [
            schema.newsTickerTagReviews.eventId,
            schema.newsTickerTagReviews.ticker,
          ],
          set: {
            decision: args.present ? "confirmed" : "rejected",
            reviewedAt: now,
          },
        });
        if (args.present) {
          await db.insert(schema.newsTickerTags).values({
            eventId: args.eventId, ticker: args.ticker, source: "manual",
            confidence: 1, evidence: "수동 태그", createdAt: now,
          }).onConflictDoUpdate({
            target: [schema.newsTickerTags.eventId, schema.newsTickerTags.ticker],
            set: { source: "manual", confidence: 1, evidence: "수동 태그" },
          });
        } else {
          await db.delete(schema.newsTickerTags).where(and(
            eq(schema.newsTickerTags.eventId, args.eventId),
            eq(schema.newsTickerTags.ticker, args.ticker),
          ));
        }
        invalidate(ctx, "news");
        return {
          ok: true,
          messageKo: args.present ? "태그를 확정했습니다." : "태그를 삭제하고 재태깅 제외로 기록했습니다.",
        };
      },
    }),

    getTickerNews: defineAction({
      description:
        "Ticker-tagged news feed with event-to-price reaction: for each tagged event, stored daily closes around the event date give -5/-1/0/+1/+5 trading-day returns for the ticker and SPY, plus excess return. Reaction is observed co-movement, not causal attribution.",
      request: z.object({
        ticker: z.string().trim().max(12).default(""),
        limit: z.number().int().min(1).max(100).default(40),
      }),
      response: z.object({
        items: z.array(z.object({
          eventId: z.number(), titleKo: z.string(), category: z.string(),
          importance: z.number(), verificationLevel: z.string(),
          eventTime: z.string().nullable(), updatedAt: z.string(),
          tags: z.array(z.object({
            ticker: z.string(), source: z.string(),
            confidence: num(), evidence: z.string().nullable(),
          })),
          reaction: z.object({
            ticker: z.string(), eventDate: z.string().nullable(),
            retM5: num(), retM1: num(), ret0: num(),
            retP1: num(), retP5: num(),
            spyRetP5: num(), excessP5: num(),
            noteKo: z.string(),
          }).nullable(),
        })),
        tagCounts: z.array(z.object({ ticker: z.string(), n: z.number() })),
        coverage: z.object({
          totalEvents: z.number(), taggedEvents: z.number(),
          tags: z.number(), coveragePct: num(),
          manualTags: z.number(), rejectedReviews: z.number(),
        }),
        reviewQueue: z.array(z.object({
          eventId: z.number(), titleKo: z.string(), ticker: z.string(),
          confidence: num(), evidence: z.string().nullable(),
        })),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const allTags = await db.select().from(schema.newsTickerTags);
        const tagsByEvent = new Map<number, typeof allTags>();
        const countByTicker = new Map<string, number>();
        for (const t of allTags) {
          const list = tagsByEvent.get(t.eventId) ?? [];
          list.push(t);
          tagsByEvent.set(t.eventId, list);
          countByTicker.set(t.ticker, (countByTicker.get(t.ticker) ?? 0) + 1);
        }
        const wantedTicker = args.ticker.toUpperCase();
        const eventIds = wantedTicker
          ? [...new Set(allTags.filter((t) => t.ticker === wantedTicker).map((t) => t.eventId))]
          : [...tagsByEvent.keys()];
        const events = eventIds.length > 0
          ? await db.select().from(schema.newsEvents)
              .where(inArray(schema.newsEvents.id, eventIds))
              .orderBy(desc(schema.newsEvents.updatedAt))
              .limit(args.limit)
          : [];
        // Price reaction from stored bars only.
        const reactionFor = async (
          ticker: string, eventTime: string | null, updatedAt: Date,
        ) => {
          const eventDate = (eventTime ?? updatedAt.toISOString()).slice(0, 10);
          const load = async (symbol: string) => {
            const rows = await db.select({
              date: schema.priceHistoryCanonical.date,
              close: schema.priceHistoryCanonical.close,
            }).from(schema.priceHistoryCanonical)
              .where(eq(schema.priceHistoryCanonical.symbol, symbol))
              .orderBy(schema.priceHistoryCanonical.date);
            return rows;
          };
          const [bars, spyBars] = await Promise.all([load(ticker), load("SPY")]);
          if (bars.length === 0) {
            return {
              ticker, eventDate, retM5: null, retM1: null, ret0: null,
              retP1: null, retP5: null, spyRetP5: null, excessP5: null,
              noteKo: "저장 일봉이 없어 가격 반응을 계산할 수 없습니다.",
            };
          }
          // Anchor: first trading day on/after the event date.
          let anchor = bars.findIndex((b) => b.date >= eventDate);
          if (anchor < 0) anchor = bars.length - 1;
          const retAt = (rows: typeof bars, offset: number): number | null => {
            const baseIdx = rows === bars
              ? anchor - 1
              : (() => {
                  const idx = rows.findIndex((b) => b.date >= eventDate);
                  return (idx < 0 ? rows.length - 1 : idx) - 1;
                })();
            const base = rows[baseIdx];
            const target = rows[baseIdx + 1 + offset];
            if (!base || !target || base.close <= 0) return null;
            return (target.close / base.close - 1) * 100;
          };
          const retP5 = retAt(bars, 5);
          const spyRetP5 = retAt(spyBars, 5);
          return {
            ticker,
            eventDate: bars[anchor]?.date ?? eventDate,
            retM5: retAt(bars, -5),
            retM1: retAt(bars, -1),
            ret0: retAt(bars, 0),
            retP1: retAt(bars, 1),
            retP5,
            spyRetP5,
            excessP5: retP5 !== null && spyRetP5 !== null ? retP5 - spyRetP5 : null,
            noteKo: "사건일 직전 거래일 종가 대비 수익률입니다. 동행 관측이며 인과관계 단정이 아닙니다.",
          };
        };
        const items = await Promise.all(events.map(async (ev) => {
          const tags = tagsByEvent.get(ev.id) ?? [];
          const focus = wantedTicker
            ? tags.find((t) => t.ticker === wantedTicker)
            : tags[0];
          return {
            eventId: ev.id,
            titleKo: ev.titleKo,
            category: ev.category,
            importance: ev.importance,
            verificationLevel: ev.verificationLevel,
            eventTime: ev.eventTime,
            updatedAt: ev.updatedAt.toISOString(),
            tags: tags.map((t) => ({
              ticker: t.ticker, source: t.source,
              confidence: t.confidence, evidence: t.evidence,
            })),
            reaction: focus
              ? await reactionFor(focus.ticker, ev.eventTime, ev.updatedAt)
              : null,
          };
        }));
        const coverageRows = await db.all<{
          total: number; tagged: number; rejected: number;
        }>(sql`
          SELECT (SELECT count(*) FROM news_events) AS total,
            (SELECT count(DISTINCT event_id) FROM news_ticker_tags) AS tagged,
            (SELECT count(*) FROM news_ticker_tag_reviews
              WHERE decision = 'rejected') AS rejected`);
        const reviews = await db.select().from(schema.newsTickerTagReviews);
        const reviewed = new Set(
          reviews.map((r) => `${r.eventId}|${r.ticker}`),
        );
        const queueTags = allTags
          .filter((t) => t.source === "auto"
            && (t.confidence ?? 1) < 0.9
            && !reviewed.has(`${t.eventId}|${t.ticker}`))
          .sort((a, b) => (a.confidence ?? 1) - (b.confidence ?? 1))
          .slice(0, 30);
        const queueEvents = queueTags.length > 0
          ? await db.select({
              id: schema.newsEvents.id, titleKo: schema.newsEvents.titleKo,
            }).from(schema.newsEvents)
              .where(inArray(
                schema.newsEvents.id,
                [...new Set(queueTags.map((t) => t.eventId))],
              ))
          : [];
        const titleByEvent = new Map(queueEvents.map((e) => [e.id, e.titleKo]));
        const totalEvents = Number(coverageRows[0]?.total ?? 0);
        const taggedEvents = Number(coverageRows[0]?.tagged ?? 0);
        return {
          items,
          tagCounts: [...countByTicker.entries()]
            .map(([ticker, n]) => ({ ticker, n }))
            .sort((a, b) => b.n - a.n).slice(0, 40),
          coverage: {
            totalEvents,
            taggedEvents,
            tags: allTags.length,
            coveragePct: totalEvents > 0
              ? (taggedEvents / totalEvents) * 100 : null,
            manualTags: allTags.filter((t) => t.source === "manual").length,
            rejectedReviews: Number(coverageRows[0]?.rejected ?? 0),
          },
          reviewQueue: queueTags.map((t) => ({
            eventId: t.eventId,
            titleKo: titleByEvent.get(t.eventId) ?? "",
            ticker: t.ticker,
            confidence: t.confidence,
            evidence: t.evidence,
          })),
          noteKo: "가격 반응은 저장 일봉의 관측 수익률입니다. 사건과 가격의 인과관계를 단정하지 않습니다. 낮은 신뢰도 자동 태그는 검토 큐에서 확정하거나 삭제할 수 있고, 삭제 기록은 재태깅에서 유지됩니다.",
        };
      },
    }),

    // ------------------------------------------------ workspace
    // P1-4: layout is server-canonical user state, so its whole-
    // replace save carries a version like terminal state. The stored
    // value was a bare panels array before P1-4 (reads as version 0);
    // new saves store { panels, version }.
    getWorkspaceLayout: defineAction({
      description:
        "Returns the saved multi-panel workspace layout (panel keys, order and widths) or the default layout, with the version a save must present as baseVersion (P1-4).",
      request: z.object({}),
      response: z.object({
        panels: z.array(z.object({
          key: z.string(), width: z.enum(["half", "full"]),
        })),
        version: z.number(),
      }),
      async handler(ctx) {
        const { panels, version } = await loadWorkspaceLayout(ctx);
        return { panels, version };
      },
    }),

    setWorkspaceLayout: defineAction({
      description: "Saves the multi-panel workspace layout (order and widths). Pass baseVersion from getWorkspaceLayout: a stale baseVersion is rejected instead of clobbering a newer save (P1-4); omitting it (null) keeps the legacy unconditional replace.",
      request: z.object({
        panels: z.array(z.object({
          key: z.string().trim().min(1).max(40),
          width: z.enum(["half", "full"]),
        })).min(1).max(12),
        baseVersion: z.number().int().min(0).nullable().default(null),
      }),
      response: z.object({
        ok: z.boolean(), messageKo: z.string(), version: z.number(),
      }),
      async handler(ctx, args) {
        const current = await loadWorkspaceLayout(ctx);
        if (args.baseVersion !== null && args.baseVersion !== current.version) {
          throw new Error(
            `다른 화면에서 레이아웃이 먼저 저장됐습니다 (현재 버전 ${current.version}). 최신 레이아웃을 다시 불러온 뒤 저장하세요.`,
          );
        }
        const version = current.version + 1;
        await writeSetting(
          ctx, "workspace_layout_v1",
          JSON.stringify({ panels: args.panels, version }),
        );
        invalidate(ctx, "terminal");
        return {
          ok: true, messageKo: "워크스페이스 레이아웃을 저장했습니다.", version,
        };
      },
    }),

    exportData: defineAction({
      description:
        "Exports a stored dataset as CSV or JSON text for download: portfolio ledger, quarantine queue, SEC filing stream, treasury auctions, adjusted prices for one symbol, or news ticker tags. Export is generated from stored rows only.",
      request: z.object({
        dataset: z.enum([
          "portfolio", "quarantine", "sec-stream", "auctions",
          "adjusted", "news-tags",
        ]),
        format: z.enum(["csv", "json"]).default("csv"),
        symbol: z.string().trim().max(12).default(""),
      }),
      response: z.object({
        filename: z.string(), mimeType: z.string(),
        content: z.string(), rows: z.number(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        let records: Record<string, unknown>[] = [];
        if (args.dataset === "portfolio") {
          const rows = await db.select().from(schema.portfolioTransactions)
            .orderBy(schema.portfolioTransactions.tradeDate, schema.portfolioTransactions.id);
          records = rows.map((r) => ({
            id: r.id, tradeDate: r.tradeDate, symbol: r.symbol, kind: r.kind,
            quantity: r.quantity, price: r.price, amountUsd: r.amountUsd,
            feeUsd: r.feeUsd, fxRate: r.fxRate, note: r.note,
          }));
        } else if (args.dataset === "quarantine") {
          const rows = await db.select().from(schema.quarantineReviews)
            .orderBy(desc(schema.quarantineReviews.updatedAt));
          records = rows.map((r) => ({
            itemKey: r.itemKey, symbol: r.symbol, metric: r.metric,
            value: r.value, gateStatus: r.gateStatus,
            reasons: r.reasonsJson, reviewState: r.reviewState,
            note: r.note, asOf: r.asOf,
          }));
        } else if (args.dataset === "sec-stream") {
          const rows = await db.select().from(schema.secFilingStream)
            .orderBy(desc(schema.secFilingStream.id)).limit(2000);
          records = rows.map((r) => ({
            accessionNumber: r.accessionNumber, cik: r.cik, ticker: r.ticker,
            companyName: r.companyName, form: r.form, filedAt: r.filedAt,
            acceptanceDatetime: r.acceptanceDatetime, indexUrl: r.indexUrl,
          }));
        } else if (args.dataset === "auctions") {
          const rows = await db.select().from(schema.treasuryAuctions)
            .orderBy(desc(schema.treasuryAuctions.auctionDate));
          records = rows.map((r) => ({
            cusip: r.cusip, auctionDate: r.auctionDate,
            securityType: r.securityType, securityTerm: r.securityTerm,
            offeringAmount: r.offeringAmount, highYield: r.highYield,
            highDiscountRate: r.highDiscountRate, bidToCover: r.bidToCover,
            totalAccepted: r.totalAccepted,
            indirectAccepted: r.indirectAccepted,
            directAccepted: r.directAccepted,
            dealerAccepted: r.dealerAccepted,
          }));
        } else if (args.dataset === "adjusted") {
          const symbol = args.symbol.toUpperCase() || "SPY";
          const rows = await db.select().from(schema.adjustedPrices)
            .where(eq(schema.adjustedPrices.symbol, symbol))
            .orderBy(schema.adjustedPrices.date);
          records = rows.map((r) => ({
            symbol: r.symbol, date: r.date, close: r.close,
            adjClose: r.adjClose, dividend: r.dividend,
            splitFactor: r.splitFactor, source: r.source,
          }));
        } else {
          const rows = await db.select().from(schema.newsTickerTags)
            .orderBy(desc(schema.newsTickerTags.eventId));
          records = rows.map((r) => ({
            eventId: r.eventId, ticker: r.ticker, source: r.source,
            confidence: r.confidence, evidence: r.evidence,
          }));
        }
        const stamp = new Date().toISOString().slice(0, 10);
        if (args.format === "json") {
          return {
            filename: `financial-monitor-${args.dataset}-${stamp}.json`,
            mimeType: "application/json",
            content: JSON.stringify(records, null, 2),
            rows: records.length,
          };
        }
        const headers = records.length > 0 ? Object.keys(records[0] ?? {}) : [];
        const escape = (v: unknown) => {
          if (v === null || v === undefined) return "";
          const s = String(v);
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const content = [
          headers.join(","),
          ...records.map((r) => headers.map((h) => escape(r[h])).join(",")),
        ].join("\n");
        return {
          filename: `financial-monitor-${args.dataset}-${stamp}.csv`,
          mimeType: "text/csv",
          content,
          rows: records.length,
        };
      },
    }),

    // ------------------------------------------------ chart annotations
    getChartAnnotations: defineAction({
      description: "Lists chart annotations for one symbol, oldest first.",
      request: z.object({ symbol: symbolSchema }),
      response: z.object({
        items: z.array(z.object({
          id: z.number(), symbol: z.string(), date: z.string(),
          price: num(), label: z.string(), note: z.string().nullable(),
        })),
      }),
      async handler(ctx, args) {
        const rows = await ctx.db<typeof schema>().select()
          .from(schema.chartAnnotations)
          .where(eq(schema.chartAnnotations.symbol, args.symbol))
          .orderBy(schema.chartAnnotations.date);
        return {
          items: rows.map((r) => ({
            id: r.id, symbol: r.symbol, date: r.date, price: r.price,
            label: r.label, note: r.note,
          })),
        };
      },
    }),

    addChartAnnotation: defineAction({
      description:
        "Adds a user chart annotation (date, optional price, label, note) for one symbol. Price defaults to the stored close on that date when available.",
      request: z.object({
        symbol: symbolSchema,
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        price: z.number().min(0).max(1e7).nullable().default(null),
        label: z.string().trim().min(1).max(120),
        note: z.string().trim().max(500).default(""),
      }),
      response: z.object({ ok: z.boolean(), id: z.number().nullable(), messageKo: z.string() }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        let price = args.price;
        if (price === null) {
          const rows = await db.select({ close: schema.priceHistoryCanonical.close })
            .from(schema.priceHistoryCanonical)
            .where(and(
              eq(schema.priceHistoryCanonical.symbol, args.symbol),
              eq(schema.priceHistoryCanonical.date, args.date),
            )).limit(1);
          price = rows[0]?.close ?? null;
        }
        const now = new Date();
        const inserted = await db.insert(schema.chartAnnotations).values({
          symbol: args.symbol, date: args.date, price,
          label: args.label, note: args.note || null,
          createdAt: now, updatedAt: now,
        }).returning({ id: schema.chartAnnotations.id });
        invalidate(ctx, "annotations");
        return {
          ok: true, id: inserted[0]?.id ?? null,
          messageKo: "차트 주석을 저장했습니다.",
        };
      },
    }),

    deleteChartAnnotation: defineAction({
      description:
        "Deletes one chart annotation by id. Destructive: requires confirm=true; an optional idempotencyKey makes retries replay the first result.",
      request: z.object({
        id: z.number().int().positive(),
        confirm: z.boolean().default(false),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        ok: z.boolean(), messageKo: z.string(), duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
        if (!args.confirm) {
          return { ok: false, messageKo: "주석 삭제는 되돌릴 수 없습니다. confirm=true로 다시 호출하세요." };
        }
        return withIdempotency(ctx, {
          action: "deleteChartAnnotation", key: args.idempotencyKey,
          payload: { id: args.id },
        }, async () => {
          await ctx.db<typeof schema>().delete(schema.chartAnnotations)
            .where(eq(schema.chartAnnotations.id, args.id));
          invalidate(ctx, "annotations");
          return { ok: true, messageKo: "주석을 삭제했습니다." };
        });
      },
    }),

    // ------------------------------------------------ consensus / options
    syncConsensusSnapshots: defineAction({
      description:
        "Normalizes Finnhub earnings-calendar consensus into snapshots, preserving each value change as a new as_of revision instead of overwriting. Direct earnings rows from the ingest payload keep exact revenue estimate/actual and use the fiscal quarter (YYYYQn) as period with the report date separate; stored calendar rows fill symbols/dates the direct payload did not cover. Finnhub full estimates/price targets are premium and are not collected.",
      request: z.object({
        earnings: z.array(z.object({
          symbol: z.string().trim().min(1).max(12),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          quarter: z.number().int().min(1).max(4).nullable().optional(),
          year: z.number().int().min(2000).max(2100).nullable().optional(),
          epsEstimate: z.number().finite().nullable().optional(),
          epsActual: z.number().finite().nullable().optional(),
          revenueEstimate: z.number().finite().nullable().optional(),
          revenueActual: z.number().finite().nullable().optional(),
        })).max(2000).default([]),
      }),
      response: z.object({
        scanned: z.number(), stored: z.number(),
        unchanged: z.number(),
        withActual: z.number(), skippedEmpty: z.number(),
        removedEmpty: z.number(), noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.calendarEvents)
          .where(eq(schema.calendarEvents.kind, "earnings"));
        const now = new Date();
        // P2-2d: stamp the security-master link from the current
        // ticker interval; symbols without one stay null (no guess).
        const tickerLinks = await db.select({
          ticker: schema.securityTickers.ticker,
          securityId: schema.securityTickers.securityId,
        }).from(schema.securityTickers)
          .where(isNull(schema.securityTickers.validTo));
        const securityIdBySymbol = new Map(
          tickerLinks.map((row) => [row.ticker, row.securityId]),
        );
        type Snap = typeof schema.consensusSnapshots.$inferInsert;
        const byKey = new Map<string, Snap>();
        let skippedEmpty = 0;
        const directCovered = new Set<string>();
        for (const e of args.earnings) {
          const symbol = e.symbol.toUpperCase();
          directCovered.add(`${symbol}|${e.date}`);
          const snap: Snap = {
            symbol,
            period: e.year && e.quarter ? `${e.year}Q${e.quarter}` : e.date,
            reportDate: e.date,
            epsEstimate: e.epsEstimate ?? null,
            revenueEstimate: e.revenueEstimate === 0
              ? null : e.revenueEstimate ?? null,
            epsActual: e.epsActual ?? null,
            revenueActual: e.revenueActual === 0
              ? null : e.revenueActual ?? null,
            source: "finnhub-calendar",
            asOf: now,
            securityId: securityIdBySymbol.get(symbol) ?? null,
          };
          if (snap.epsEstimate === null && snap.revenueEstimate === null
            && snap.epsActual === null && snap.revenueActual === null) {
            skippedEmpty += 1;
            continue;
          }
          byKey.set(`${symbol}|${snap.period}`, snap);
        }
        if (args.earnings.length > 0) {
          await recordConsensusSeen(
            ctx, args.earnings.map((e) => e.symbol),
          ).catch(() => undefined);
        }
        for (const row of rows) {
          const parts = row.id.split(":");
          const symbol = (parts[1] ?? "").toUpperCase();
          if (!symbol) continue;
          if (directCovered.has(`${symbol}|${row.eventDate}`)) continue;
          const ref = row.referencePeriod ?? "";
          const revMatch = ref.match(/매출 예상 \$([0-9.]+)B/);
          const actualMatch = ref.match(/EPS 실제 (-?[0-9.]+)/);
          const revenueEstimate = revMatch ? Number(revMatch[1]) * 1e9 : null;
          const snap: Snap = {
            symbol,
            period: row.eventDate,
            reportDate: row.eventDate,
            epsEstimate: row.consensusValue,
            // A stored 0 revenue estimate is Finnhub's no-estimate
            // placeholder, not a forecast of zero sales.
            revenueEstimate: revenueEstimate === 0 ? null : revenueEstimate,
            epsActual: actualMatch ? Number(actualMatch[1]) : null,
            revenueActual: null,
            source: "finnhub-calendar",
            asOf: now,
            securityId: securityIdBySymbol.get(symbol) ?? null,
          };
          // Empty shells (no estimate and no actual) are not
          // consensus data; storing them polluted the panel with
          // blank rows and near-duplicate shifted dates.
          if (snap.epsEstimate === null && snap.revenueEstimate === null
            && snap.epsActual === null) {
            skippedEmpty += 1;
            continue;
          }
          const key = `${symbol}|${row.eventDate}`;
          const prev = byKey.get(key);
          if (!prev) { byKey.set(key, snap); continue; }
          const score = (x: Snap) =>
            (x.epsActual !== null && x.epsActual !== undefined ? 4 : 0)
            + (x.epsEstimate !== null && x.epsEstimate !== undefined ? 2 : 0)
            + (x.revenueEstimate !== null && x.revenueEstimate !== undefined ? 1 : 0);
          if (score(snap) > score(prev)) byKey.set(key, snap);
        }
        const snaps = [...byKey.values()];
        // P0-4 revision history: a changed consensus becomes a new
        // as_of snapshot; an unchanged one writes nothing, so history
        // records revisions, not sync runs. Incoming nulls never
        // erase a known value (merged against the latest revision).
        const latestRows = await latestConsensus(db, "", 100000);
        const latestByKey = new Map(
          latestRows.map((r) => [`${r.symbol}|${r.period}|${r.source}`, r]),
        );
        const revisions: Snap[] = [];
        let unchanged = 0;
        for (const snap of snaps) {
          const prev = latestByKey.get(
            `${snap.symbol}|${snap.period}|${snap.source}`,
          );
          const merged: Snap = {
            ...snap,
            epsEstimate: snap.epsEstimate ?? prev?.epsEstimate ?? null,
            revenueEstimate: snap.revenueEstimate ?? prev?.revenueEstimate ?? null,
            epsActual: snap.epsActual ?? prev?.epsActual ?? null,
            revenueActual: snap.revenueActual ?? prev?.revenueActual ?? null,
          };
          if (prev
            && merged.epsEstimate === prev.epsEstimate
            && merged.revenueEstimate === prev.revenueEstimate
            && merged.epsActual === prev.epsActual
            && merged.revenueActual === prev.revenueActual
            && merged.reportDate === prev.reportDate) {
            unchanged += 1;
            continue;
          }
          revisions.push(merged);
        }
        for (let i = 0; i < revisions.length; i += 200) {
          await db.insert(schema.consensusSnapshots)
            .values(revisions.slice(i, i + 200))
            .onConflictDoNothing();
        }
        // Remove previously stored empty shells (no estimate and no
        // actual in any revision); real revision history stays.
        const beforeRows = await db.all<{ n: number }>(sql`
          SELECT count(*) AS n FROM consensus_snapshots`);
        await db.run(sql`
          UPDATE consensus_snapshots SET revenue_estimate = NULL
          WHERE revenue_estimate = 0`);
        await db.run(sql`
          DELETE FROM consensus_snapshots
          WHERE eps_estimate IS NULL AND revenue_estimate IS NULL
            AND eps_actual IS NULL AND revenue_actual IS NULL`);
        // Same-key rows with different as_of are revision history
        // (P0-4), not duplicates; only empty shells are removed.
        const afterRows = await db.all<{ n: number }>(sql`
          SELECT count(*) AS n FROM consensus_snapshots`);
        const removedEmpty = Math.max(
          0, Number(beforeRows[0]?.n ?? 0) - Number(afterRows[0]?.n ?? 0));
        // Record the sync itself: unchanged values write no revision,
        // so max(as_of) alone would look stale while syncs run daily.
        await db.insert(schema.settings)
          .values({ key: "consensus_last_sync_at", value: now.toISOString() })
          .onConflictDoUpdate({
            target: schema.settings.key,
            set: { value: now.toISOString() },
          });
        invalidate(ctx, "consensus", "operations");
        return {
          scanned: rows.length + args.earnings.length,
          stored: revisions.length,
          unchanged,
          withActual: snaps.filter((s) => s.epsActual !== null).length,
          skippedEmpty,
          removedEmpty,
          noteKo: "Finnhub 본격 컨센서스(추정치·목표주가)는 유료라 수집하지 않습니다. 무료 실적 일정의 EPS·매출 예상과 실제치를 정규화하며, 직접 행은 회계분기와 발표일을 분리하고 매출 실제치까지 보존합니다. 값이 바뀐 경우에만 새 개정 스냅샷으로 이력을 남깁니다.",
        };
      },
    }),

    getConsensus: defineAction({
      description:
        "Latest consensus revision per report for one symbol or the soonest reports, with as-of time, revision count and (for one symbol) the full revision history. EPS surprise where an actual exists. Forward P/E is computed only when a stored estimate and price both exist; otherwise it stays null.",
      request: z.object({
        symbol: z.string().trim().max(12).default(""),
        limit: z.number().int().min(1).max(100).default(40),
      }),
      response: z.object({
        items: z.array(z.object({
          symbol: z.string(), reportDate: z.string().nullable(),
          epsEstimate: num(), revenueEstimate: num(),
          epsActual: num(), surprise: num(), surprisePct: num(),
          lastClose: num(), forwardPe: num(),
          asOf: z.string(), revisions: z.number(),
        })),
        history: z.array(z.object({
          symbol: z.string(), reportDate: z.string().nullable(),
          epsEstimate: num(), revenueEstimate: num(),
          epsActual: num(), asOf: z.string(),
        })),
        coverage: z.object({
          coreTotal: z.number(), coreRequested: z.number(),
          coreSeen: z.number(), coreWithSnapshot: z.number(),
          symbolsWithSnapshot: z.number(), snapshots: z.number(),
          revisions: z.number(), lastSyncAt: z.string().nullable(),
        }),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const symbol = args.symbol.toUpperCase();
        const rows = await latestConsensus(db, symbol, args.limit);
        // Revision history is per-symbol (the full table's history
        // would swamp the panel); newest revision first.
        const historyRows = symbol
          ? await db.select().from(schema.consensusSnapshots)
              .where(eq(schema.consensusSnapshots.symbol, symbol))
              .orderBy(
                desc(schema.consensusSnapshots.reportDate),
                desc(schema.consensusSnapshots.asOf),
              )
              .limit(100)
          : [];
        const closes = await latestCloses(ctx, [...new Set(rows.map((r) => r.symbol))]);
        const coverageRows = await db.all<{
          core_total: number; core_requested: number; core_seen: number;
          core_snapshot: number; symbols_snapshot: number;
          snapshots: number; distinct_reports: number;
        }>(sql`
          SELECT
            (SELECT count(*) FROM universe_members
              WHERE listed = 1 AND security_type IN ('common', 'adr')
                AND COALESCE(grade, provisional_grade) = 'core') AS core_total,
            (SELECT count(*) FROM consensus_collection_state s
              JOIN universe_members u ON u.symbol = s.symbol
              WHERE COALESCE(u.grade, u.provisional_grade) = 'core')
              AS core_requested,
            (SELECT count(*) FROM consensus_collection_state s
              JOIN universe_members u ON u.symbol = s.symbol
              WHERE COALESCE(u.grade, u.provisional_grade) = 'core'
                AND s.last_seen_at IS NOT NULL) AS core_seen,
            (SELECT count(DISTINCT c.symbol) FROM consensus_snapshots c
              JOIN universe_members u ON u.symbol = c.symbol
              WHERE COALESCE(u.grade, u.provisional_grade) = 'core')
              AS core_snapshot,
            (SELECT count(DISTINCT symbol) FROM consensus_snapshots)
              AS symbols_snapshot,
            (SELECT count(*) FROM consensus_snapshots) AS snapshots,
            (SELECT count(*) FROM (
              SELECT symbol, period, source FROM consensus_snapshots
              GROUP BY symbol, period, source)) AS distinct_reports`);
        const lastSyncAt = await readSetting(ctx, "consensus_last_sync_at");
        return {
          items: rows.map((r) => {
            const close = closes.get(r.symbol)?.close ?? null;
            const surprise = r.epsEstimate !== null && r.epsActual !== null
              ? r.epsActual - r.epsEstimate : null;
            return {
              symbol: r.symbol,
              reportDate: r.reportDate,
              epsEstimate: r.epsEstimate,
              revenueEstimate: r.revenueEstimate,
              epsActual: r.epsActual,
              surprise,
              surprisePct: surprise !== null && r.epsEstimate
                ? (surprise / Math.abs(r.epsEstimate)) * 100 : null,
              lastClose: close,
              // Annualized single-quarter estimate is an approximation
              // and labeled as such in the note; only when positive.
              forwardPe: close !== null && r.epsEstimate !== null && r.epsEstimate > 0
                ? close / (r.epsEstimate * 4) : null,
              asOf: new Date(r.asOfMs).toISOString(),
              revisions: r.revisions,
            };
          }),
          history: historyRows.map((r) => ({
            symbol: r.symbol,
            reportDate: r.reportDate,
            epsEstimate: r.epsEstimate,
            revenueEstimate: r.revenueEstimate,
            epsActual: r.epsActual,
            asOf: r.asOf.toISOString(),
          })),
          coverage: {
            coreTotal: Number(coverageRows[0]?.core_total ?? 0),
            coreRequested: Number(coverageRows[0]?.core_requested ?? 0),
            coreSeen: Number(coverageRows[0]?.core_seen ?? 0),
            coreWithSnapshot: Number(coverageRows[0]?.core_snapshot ?? 0),
            symbolsWithSnapshot:
              Number(coverageRows[0]?.symbols_snapshot ?? 0),
            snapshots: Number(coverageRows[0]?.snapshots ?? 0),
            revisions: Math.max(0,
              Number(coverageRows[0]?.snapshots ?? 0)
              - Number(coverageRows[0]?.distinct_reports ?? 0)),
            lastSyncAt,
          },
          noteKo: "선행 P/E는 분기 EPS 예상×4 연율 환산 근사입니다. 연간 컨센서스가 아니므로 방향성 참고로만 보세요. 예상치가 없으면 비웁니다. 실적 일정은 Finnhub 벤더 일정으로 회사 IR 확정 일정과 구분됩니다. 핵심급 종목은 무료 한도 안에서 순환 조회하며, 요청했지만 추정치가 없던 종목도 확인 상태로 기록합니다.",
        };
      },
    }),

    getOptionChainStatus: defineAction({
      description:
        "Reports option-chain availability honestly: no verified free official chain source exists in this environment (Nasdaq official chain needs a paid Cloud Data Service account; the public endpoint times out), so stored snapshots are listed if any and the input-based Black-Scholes/IV calculator remains the tool. Nothing is synthesized.",
      request: z.object({
        symbol: z.string().trim().max(12).default(""),
      }),
      response: z.object({
        available: z.boolean(),
        snapshots: z.array(z.object({
          symbol: z.string(), expiry: z.string(),
          underlyingPrice: num(), source: z.string(), fetchedAt: z.string(),
        })),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const symbol = args.symbol.toUpperCase();
        const rows = await db.select({
          symbol: schema.optionChainSnapshots.symbol,
          expiry: schema.optionChainSnapshots.expiry,
          underlyingPrice: schema.optionChainSnapshots.underlyingPrice,
          source: schema.optionChainSnapshots.source,
          fetchedAt: schema.optionChainSnapshots.fetchedAt,
        }).from(schema.optionChainSnapshots)
          .where(symbol ? eq(schema.optionChainSnapshots.symbol, symbol) : undefined)
          .orderBy(desc(schema.optionChainSnapshots.fetchedAt)).limit(20);
        return {
          available: rows.length > 0,
          snapshots: rows.map((r) => ({
            ...r, fetchedAt: r.fetchedAt.toISOString(),
          })),
          noteKo: "검증된 무료 공식 옵션체인 소스가 없습니다. Nasdaq 공식 체인은 유료 Cloud Data Service 계정이 필요하고, 공개 엔드포인트는 이 환경에서 시간 초과됩니다. 체인을 합성하지 않으며, 파생 화면의 입력 기반 블랙-숄즈·내재변동성 계산기를 사용하세요.",
        };
      },
    }),

    bootstrapRoadmapData: defineAction({
      description:
        "Runs the roadmap data bootstrap in one pass: tracked adjusted-price collection, Treasury auction results, consensus snapshot sync, news ticker tagging, stage-3 linkage chunks (insider core rotation, 13F latest+previous quarter, House PTR transaction parsing, each time-bounded), and quarantine queue sync. Each step is isolated so one source failure does not block the others; per-step results are returned. Used as the post-submit initial collection and from the weekly job; it never seeds user portfolio data and never alters gate verdicts.",
      request: z.object({ idempotencyKey: idempotencyKeySchema }),
      response: z.object({
        steps: z.array(z.object({
          step: z.string(), ok: z.boolean(), detailKo: z.string(),
        })),
        runId: z.number(),
        noteKo: z.string(),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
      return withIdempotency(ctx, {
        action: "bootstrapRoadmapData", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        const db = ctx.db<typeof schema>();
        // Every bootstrap leaves an operation_runs record (the first
        // post-submit run left none, so its execution was unverifiable
        // from the store).
        const insertedRun = await db.insert(schema.operationRuns).values({
          jobKey: "bootstrap",
          trigger: "bootstrap",
          status: "running",
          startedAt: new Date(),
          summary: "로드맵 초기 수집 (조정종가·입찰·컨센서스·태깅·전망연결·격리·SEC 스트림)",
          agentTasks: 0,
        }).returning({ id: schema.operationRuns.id });
        const runId = insertedRun[0]?.id ?? 0;
        const steps: { step: string; ok: boolean; detailKo: string }[] = [];
        const run = async (step: string, fn: () => Promise<string>) => {
          try {
            steps.push({ step, ok: true, detailKo: await fn() });
          } catch (error) {
            steps.push({
              step, ok: false,
              detailKo: (error instanceof Error ? error.message : String(error)).slice(0, 200),
            });
          }
        };
        await run("adjusted-prices", async () => {
          const r = await actions.collectAdjustedPrices.handler(ctx, {
            scope: "tracked", symbols: [], maxSymbols: 30, range: "5y",
          });
          return `종목 ${r.succeeded}/${r.processed} · 조정 행 ${r.adjustedRows} · 기업행동 ${r.corporateActions}`;
        });
        await run("price-completion", async () => {
          const r = await actions.collectAdjustedPrices.handler(ctx, {
            scope: "core-extended", symbols: [], maxSymbols: 60, range: "5y",
          });
          return `핵심·확장급 가격 완결 ${r.succeeded}/${r.processed}종목 · 조정 행 ${r.adjustedRows} · 기업행동 ${r.corporateActions} · 남은 미완결 약 ${r.remainingIncomplete ?? 0}종목`;
        });
        await run("treasury-auctions", async () => {
          const r = await actions.collectAuctionResults.handler(ctx, {});
          return r.messageKo;
        });
        await run("consensus", async () => {
          const r = await actions.syncConsensusSnapshots.handler(ctx, { earnings: [] });
          return `실적 일정 ${r.scanned}건 중 새 개정 ${r.stored}건 저장 · 실제치 ${r.withActual}건`;
        });
        await run("news-tags", async () => {
          const r = await actions.tagNewsTickers.handler(ctx, { limit: 1000 });
          return `뉴스 ${r.scanned}건 검사 · 태그 ${r.tags}개 (${r.taggedEvents}건)`;
        });
        await run("linkage-insider", async () => {
          const email = await deps.readContactEmail(ctx)
            .catch(() => deps.defaultContactEmail);
          const r = await collectInsider(
            ctx, email, [], Date.now() + 90_000,
          );
          return r.detailKo;
        });
        await run("linkage-13f", async () => {
          const email = await deps.readContactEmail(ctx)
            .catch(() => deps.defaultContactEmail);
          const r = await collect13F(ctx, email, Date.now() + 120_000);
          return r.detailKo;
        });
        await run("linkage-ptr", async () => {
          const r = await collectCongressPtr(ctx, Date.now() + 90_000);
          return r.detailKo;
        });
        await run("sec-stream", async () => {
          const r = await actions.collectSecStream.handler(ctx, { count: 100 });
          if (!r.ok) throw new Error(r.messageKo);
          return `전종목 공시 스트림 ${r.stored}건 저장`;
        });
        await run("quarantine-queue", async () => {
          const r = await actions.syncQuarantineQueue.handler(ctx, {});
          return `종목 ${r.scanned}개 검사 · 격리 ${r.quarantined} · 주의 ${r.caution}`;
        });
        const failedSteps = steps.filter((x) => !x.ok);
        await db.update(schema.operationRuns).set({
          status: failedSteps.length === steps.length ? "failed" : "succeeded",
          finishedAt: new Date(),
          summary: `로드맵 초기 수집 ${steps.length - failedSteps.length}/${steps.length}단계 성공`
            + (failedSteps.length > 0
              ? ` · 실패: ${failedSteps.map((x) => x.step).join(", ")}` : ""),
          error: failedSteps.length > 0
            ? failedSteps.map((x) => `${x.step}: ${x.detailKo}`).join(" | ").slice(0, 500)
            : null,
          detailJson: JSON.stringify(steps).slice(0, 8000),
        }).where(and(
          eq(schema.operationRuns.id, runId),
          eq(schema.operationRuns.status, "running"),
        ));
        invalidate(ctx, "adjusted", "sec", "quarantine", "portfolio", "consensus", "annotations", "news", "freedata", "operations", "dashboard");
        return {
          steps,
          runId,
          noteKo: "단계별 실패는 해당 단계에만 남고 나머지는 계속 진행됩니다. 실행 기록은 operation_runs에 남습니다. 사용자 포트폴리오 원장은 만들지 않으며 게이트 판정은 바꾸지 않습니다.",
        };
      });
    },
    }),
  };
  return actions;
}
