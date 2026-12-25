// Drizzle schema for the Financial Intelligence Space.
//
// SEC tables (companies/filings/fetch_logs/settings) predate the full
// service build and are preserved as-is. The tables below add: indicator
// series + observations (BLS/FRED/Treasury), policy events (Federal
// Register, Federal Reserve RSS, FOMC calendar), market quote snapshots,
// the verified news store (events/sources/claims/updates), per-provider
// connection status + call logs, and per-article user state.

import { check, index, integer, primaryKey, real, sqliteTable, sqliteView, text, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// --- SEC EDGAR (existing) ---

export const companies = sqliteTable("companies", {
  ticker: text("ticker").primaryKey(),
  cik: text("cik").notNull(),
  name: text("name"),
  exchanges: text("exchanges"),
  sicDescription: text("sic_description"),
  lastFetchedAt: integer("last_fetched_at", { mode: "timestamp_ms" }),
});

export const filings = sqliteTable(
  "filings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ticker: text("ticker").notNull(),
    cik: text("cik").notNull(),
    accessionNumber: text("accession_number").notNull(),
    form: text("form").notNull(),
    filingDate: text("filing_date").notNull(),
    reportDate: text("report_date"),
    acceptanceDatetime: text("acceptance_datetime"),
    primaryDocument: text("primary_document"),
    primaryDocDescription: text("primary_doc_description"),
    items: text("items"),
    documentUrl: text("document_url"),
    indexUrl: text("index_url").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("filings_ticker_accession_idx").on(table.ticker, table.accessionNumber)],
);

export const fetchLogs = sqliteTable("fetch_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticker: text("ticker").notNull(),
  endpoint: text("endpoint").notNull(),
  httpStatus: integer("http_status"),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  filingCount: integer("filing_count"),
  durationMs: integer("duration_ms").notNull(),
  error: text("error"),
  calledAt: integer("called_at", { mode: "timestamp_ms" }).notNull(),
});

// Key/value store: SEC contact email and operational timestamps only.
// Provider API keys (FRED / BEA / Congress.gov / Finnhub) live exclusively
// in Muse Secure Vault connectors — never in this table, source, logs or UI.
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// --- Indicator series & observations ---

// One row per tracked series. `id` is "<provider>:<seriesId>".
// Unit/frequency/seasonal-adjustment are part of the series identity so an
// index level is never confused with a growth rate, nor a yield with a
// yield change (derived changes are computed and labeled at read time).
export const indicatorSeries = sqliteTable("indicator_series", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  seriesId: text("series_id").notNull(),
  titleKo: text("title_ko").notNull(),
  unit: text("unit").notNull(),
  frequency: text("frequency").notNull(), // daily | weekly | monthly
  seasonal: text("seasonal").notNull(), // SA | NSA | NA
  category: text("category").notNull(), // rates | credit | fx | commodity | prices | labor | growth | liquidity | sentiment
  sourceUrl: text("source_url").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
}, (table) => [
    check("indicator_series_frequency_check", sql`${table.frequency} IN ('daily', 'weekly', 'monthly', 'quarterly', 'annual')`),
    check("indicator_series_seasonal_check", sql`${table.seasonal} IN ('SA', 'NSA', 'NA')`),
    check("indicator_series_category_check", sql`${table.category} IN ('banking', 'business', 'commodity', 'credit', 'cycle', 'fiscal', 'fx', 'growth', 'household-credit', 'housing', 'income', 'index', 'investment', 'labor', 'liquidity', 'prices', 'productivity', 'rates', 'risk', 'sentiment', 'trade')`),
  ]);

export const indicatorObservations = sqliteTable(
  "indicator_observations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    seriesPk: text("series_pk").notNull().references(() => indicatorSeries.id, { onDelete: "restrict" }),
    periodDate: text("period_date").notNull(), // YYYY-MM-DD, observation period start
    periodLabel: text("period_label").notNull(), // e.g. 2026-11, 2026-12-10
    value: real("value").notNull(),
    // Official release / vintage-start date when the source provides it
    // (FRED realtime_start). Null means the source did not provide a
    // per-observation release date — never inferred from fetchedAt.
    releaseDate: text("release_date"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("obs_series_period_idx").on(table.seriesPk, table.periodDate)],
);

// --- Provider connection state & call log ---

export const providerStatus = sqliteTable("provider_status", {
  provider: text("provider").primaryKey(),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }),
  lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
  lastHttpStatus: integer("last_http_status"),
  lastError: text("last_error"),
  itemCount: integer("item_count"),
});

export const providerLogs = sqliteTable("provider_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  provider: text("provider").notNull(),
  endpoint: text("endpoint").notNull(),
  httpStatus: integer("http_status"),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  itemCount: integer("item_count"),
  durationMs: integer("duration_ms").notNull(),
  error: text("error"),
  calledAt: integer("called_at", { mode: "timestamp_ms" }).notNull(),
});

// --- Policy / official events (Federal Register, Fed RSS, FOMC, Congress) ---

export const policyEvents = sqliteTable(
  "policy_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(), // executive_order | rule | proposed_rule | notice | presidential | fed_release | fomc | bill
    title: text("title").notNull(),
    summary: text("summary"),
    agency: text("agency"),
    publishedAt: text("published_at"), // ISO date or datetime as published
    effectiveDate: text("effective_date"),
    commentCloseDate: text("comment_close_date"),
    url: text("url").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("policy_provider_external_idx").on(table.provider, table.externalId),
    check("policy_events_kind_check", sql`${table.kind} IN ('executive_order', 'rule', 'proposed_rule', 'notice', 'presidential', 'fed_release', 'fed_monetary', 'fomc', 'fomc_minutes', 'bill')`),
  ],
);

// --- Market quote snapshots ---
// Price/change/asOf come from Finnhub (custom.finnhub connector) when its
// ingest has run; daily history comes from ctx.tool.finance_ticker (the
// Finnhub free tier has no historical candles). `source` records which
// channel produced the displayed price so the two are never conflated.

export const quotes = sqliteTable("quotes", {
  symbol: text("symbol").primaryKey(),
  labelKo: text("label_ko").notNull(),
  groupName: text("group_name").notNull(), // index | sector | stock | macro | watchlist
  name: text("name"),
  price: real("price"),
  change: real("change"),
  changePercent: real("change_percent"),
  currency: text("currency"),
  marketStatus: text("market_status"),
  asOf: text("as_of"),
  historyJson: text("history_json"), // [{date, close}] daily, oldest first
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  source: text("source"), // finnhub | finance
  dayOpen: real("day_open"),
  dayHigh: real("day_high"),
  dayLow: real("day_low"),
  prevClose: real("prev_close"),
}, (table) => [
    check("quotes_group_name_check", sql`${table.groupName} IN ('index', 'sector', 'stock', 'macro', 'watchlist')`),
    check("quotes_source_check", sql`${table.source} IS NULL OR ${table.source} IN ('finnhub', 'finance')`),
  ]);

// --- Verified news store ---

export const newsEvents = sqliteTable(
  "news_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    eventKey: text("event_key").notNull(),
    category: text("category").notNull(), // markets | macro | monetary | politics | world | companies | risk
    titleKo: text("title_ko").notNull(),
    summaryKo: text("summary_ko").notNull(),
    whatChanged: text("what_changed"),
    whyItMatters: text("why_it_matters"),
    marketReaction: text("market_reaction"),
    watchNext: text("watch_next"),
    eventTime: text("event_time"), // ISO datetime of the event itself
    importance: integer("importance").notNull().default(3), // 1..5
    verificationLevel: text("verification_level").notNull(), // PRIMARY_VERIFIED | INDEPENDENTLY_CORROBORATED | SINGLE_SOURCE | CONFLICT | UNVERIFIED
    relatedSeries: text("related_series"), // JSON array of indicator series ids
    dataCheck: text("data_check"), // explicit claim-vs-official-data comparison from the pipeline
    firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("news_event_key_idx").on(table.eventKey),
    check("news_events_category_check", sql`${table.category} IN ('markets', 'macro', 'monetary', 'politics', 'world', 'companies', 'risk')`),
    check("news_events_verification_level_check", sql`${table.verificationLevel} IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED')`),
    check("news_events_importance_range_check", sql`${table.importance} BETWEEN 1 AND 5`),
  ],
);

export const newsSources = sqliteTable(
  "news_sources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    eventId: integer("event_id").notNull().references(() => newsEvents.id, { onDelete: "cascade" }),
    sourceName: text("source_name").notNull(),
    title: text("title"),
    url: text("url").notNull(),
    publishedAt: text("published_at"),
    sourceType: text("source_type").notNull(), // official | media | specialist
    verificationLevel: text("verification_level").notNull(),
  },
  (table) => [uniqueIndex("news_source_event_url_idx").on(table.eventId, table.url),
    check("news_sources_source_type_check", sql`${table.sourceType} IN ('official', 'media', 'specialist')`),
    check("news_sources_verification_level_check", sql`${table.verificationLevel} IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED')`),
  ],
);

export const newsClaims = sqliteTable("news_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: integer("event_id").notNull().references(() => newsEvents.id, { onDelete: "cascade" }),
  claim: text("claim").notNull(),
  verificationLevel: text("verification_level").notNull(),
  sourceName: text("source_name"),
  sourceUrl: text("source_url"),
}, (table) => [
    check("news_claims_verification_level_check", sql`${table.verificationLevel} IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED')`),
  ]);

// Change history: every time an existing event gains a new fact or a
// correction, a row lands here instead of silently overwriting the past.
export const newsUpdates = sqliteTable("news_updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: integer("event_id").notNull().references(() => newsEvents.id, { onDelete: "cascade" }),
  note: text("note").notNull(),
  changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
});

export const userState = sqliteTable("user_state", {
  eventId: integer("event_id").primaryKey().references(() => newsEvents.id, { onDelete: "cascade" }),
  read: integer("read", { mode: "boolean" }).notNull().default(false),
  bookmarked: integer("bookmarked", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const watchlist = sqliteTable("watchlist", {
  ticker: text("ticker").primaryKey(),
  addedAt: integer("added_at", { mode: "timestamp_ms" }).notNull(),
});

// --- Security master (P2-2b, migration 0031) ---
// Internal security identity above the ticker string: one immutable
// security_id per security (share classes are separate securities
// sharing a CIK), ticker assignments as valid-time intervals, and
// link evidence with method/confidence so a name-match candidate is
// never presented as a confirmed link. cusip/figi stay null until an
// official source confirms them (P2-2e: SEC fails-to-deliver symbol/
// CUSIP pairs); the 13F name match never fills cusip. status is
// 'listed' while the screener shows the security and 'unknown' after
// it disappears — 'delisted' is reserved for confirmed delistings,
// never inferred from absence (design §9-3). Large tables
// (price_history, company_financials) deliberately carry no
// security_id column (P2-2a measurement, design §9-1): reads join
// through security_tickers instead.
export const securities = sqliteTable("securities", {
  securityId: integer("security_id").primaryKey({ autoIncrement: true }),
  cik: text("cik"),
  cusip: text("cusip"),
  cusipSource: text("cusip_source"),
  figi: text("figi"),
  figiSource: text("figi_source"),
  issuerName: text("issuer_name").notNull(),
  securityType: text("security_type"), // common|adr|preferred|warrant|unit|right|note|fund
  status: text("status").notNull(), // listed|delisted|unknown
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    index("securities_cik_idx").on(table.cik),
    uniqueIndex("securities_cusip_idx").on(table.cusip).where(sql`${table.cusip} IS NOT NULL`),
    uniqueIndex("securities_figi_idx").on(table.figi).where(sql`${table.figi} IS NOT NULL`),
    check("securities_security_type_check", sql`${table.securityType} IS NULL OR ${table.securityType} IN ('common', 'adr', 'preferred', 'warrant', 'unit', 'right', 'note', 'fund')`),
    check("securities_status_check", sql`${table.status} IN ('listed', 'delisted', 'unknown')`),
  ]);

export const securityTickers = sqliteTable("security_tickers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  exchange: text("exchange"),
  // Observation window, not listing history: validFrom is when this
  // store first saw the ticker on this security. validTo null = current.
  validFrom: integer("valid_from", { mode: "timestamp_ms" }).notNull(),
  validTo: integer("valid_to", { mode: "timestamp_ms" }),
}, (table) => [
    uniqueIndex("security_tickers_current_ticker_idx").on(table.ticker).where(sql`${table.validTo} IS NULL`),
    uniqueIndex("security_tickers_current_security_idx").on(table.securityId).where(sql`${table.validTo} IS NULL`),
    index("security_tickers_security_idx").on(table.securityId),
    index("security_tickers_ticker_idx").on(table.ticker),
    check("security_tickers_valid_window_check", sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`),
  ]);

export const securityLinks = sqliteTable("security_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  linkKind: text("link_kind").notNull(), // universe_ticker|financials_cik|cusip_13f
  linkKey: text("link_key").notNull(),
  method: text("method").notNull(), // cik_exact|cusip_exact|name_match|ticker_exchange|manual
  confidence: text("confidence").notNull(), // confirmed|candidate
  linkedAt: integer("linked_at", { mode: "timestamp_ms" }).notNull(),
  detail: text("detail"),
}, (table) => [
    uniqueIndex("security_links_identity_idx").on(table.securityId, table.linkKind, table.linkKey, table.method),
    index("security_links_kind_key_idx").on(table.linkKind, table.linkKey),
    check("security_links_link_kind_check", sql`${table.linkKind} IN ('universe_ticker', 'financials_cik', 'cusip_13f')`),
    check("security_links_method_check", sql`${table.method} IN ('cik_exact', 'cusip_exact', 'name_match', 'ticker_exchange', 'manual')`),
    check("security_links_confidence_check", sql`${table.confidence} IN ('confirmed', 'candidate')`),
  ]);

// --- CUSIP evidence (P2-2e, migration 0034) ---
// Symbol/CUSIP pairs observed in SEC fails-to-deliver official files,
// accumulated half-month by half-month. An observation is evidence,
// not a confirmed link: confirmation (securities.cusip +
// security_links cusip_exact/confirmed + holdings stamp) happens in
// cusip-links.ts only when the mutual latest observations agree 1:1
// and the symbol matches a current ticker interval. Placeholder
// symbols (XXXX/ZZZZ suffix) are never stored. Ambiguous pairs stay
// here as review evidence instead of being auto-merged.
export const cusipSymbolObservations = sqliteTable("cusip_symbol_observations", {
  cusip: text("cusip").notNull(),
  symbol: text("symbol").notNull(), // FTD raw symbol form (HEIA, ABRPRD)
  source: text("source").notNull(), // sec-ftd
  firstPeriod: text("first_period").notNull(), // YYYYMMa|YYYYMMb
  lastPeriod: text("last_period").notNull(),
  fileCount: integer("file_count").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    primaryKey({ columns: [table.cusip, table.symbol, table.source] }),
    index("cusip_symbol_observations_symbol_idx").on(table.symbol),
    check("cusip_symbol_observations_source_check", sql`${table.source} IN ('sec-ftd')`),
    check("cusip_symbol_observations_cusip_check", sql`length(${table.cusip}) = 9`),
    check("cusip_symbol_observations_window_check", sql`${table.lastPeriod} >= ${table.firstPeriod}`),
    check("cusip_symbol_observations_file_count_check", sql`${table.fileCount} >= 1`),
  ]);

// --- Grade / universe history (P2-2c, migration 0032) ---
// Point-in-time recording that starts now, never backfilled: the first
// recording writes the then-current grades and composition as a
// baseline, and every earlier interval is "시점 정보 없음" (no
// point-in-time information), never filled with current values.
// grade_history keeps confirmed (60d median dollar volume) and
// provisional (single-day dollar volume) grades as separate valid-time
// intervals per security; a new row is added only when the grade
// actually changes, with the inputs (cap + source, dollar volume +
// kind, criteria version) that produced it. universe_history records
// composition events (baseline/added/removed/grade_change/
// ticker_change) with prev/new values. Recording is diff-based
// (grade-history.ts): current member state vs the open intervals /
// latest composition event, so every recalculation path is caught and
// re-running is idempotent.
export const gradeHistory = sqliteTable("grade_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  grade: text("grade").notNull(), // core|extended|watch|excluded|unclassified
  gradeKind: text("grade_kind").notNull(), // confirmed|provisional
  criteriaVersion: text("criteria_version").notNull(),
  marketCap: real("market_cap"),
  marketCapSource: text("market_cap_source"), // nasdaq|shares_x_price|null
  dollarVolume: real("dollar_volume"),
  dollarVolumeKind: text("dollar_volume_kind"), // median60|day|null
  gradeAsOf: text("grade_as_of"), // last bar date behind a confirmed grade
  computedAt: integer("computed_at", { mode: "timestamp_ms" }).notNull(), // knowledge time
  validFrom: integer("valid_from", { mode: "timestamp_ms" }).notNull(),
  validTo: integer("valid_to", { mode: "timestamp_ms" }), // null = current interval
  source: text("source").notNull(), // baseline|list_refresh|recompute|manual
}, (table) => [
    uniqueIndex("grade_history_current_idx").on(table.securityId, table.gradeKind)
      .where(sql`${table.validTo} IS NULL`),
    index("grade_history_security_idx").on(table.securityId, table.validFrom),
    index("grade_history_ticker_idx").on(table.ticker, table.validFrom),
    check("grade_history_grade_check", sql`${table.grade} IN ('core', 'extended', 'watch', 'excluded', 'unclassified')`),
    check("grade_history_kind_check", sql`${table.gradeKind} IN ('confirmed', 'provisional')`),
    check("grade_history_market_cap_source_check", sql`${table.marketCapSource} IS NULL OR ${table.marketCapSource} IN ('nasdaq', 'shares_x_price')`),
    check("grade_history_dollar_volume_kind_check", sql`${table.dollarVolumeKind} IS NULL OR ${table.dollarVolumeKind} IN ('median60', 'day')`),
    check("grade_history_source_check", sql`${table.source} IN ('baseline', 'list_refresh', 'recompute', 'manual')`),
    check("grade_history_valid_window_check", sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`),
  ]);

export const universeHistory = sqliteTable("universe_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  event: text("event").notNull(), // baseline|added|removed|grade_change|ticker_change
  eventAt: integer("event_at", { mode: "timestamp_ms" }).notNull(),
  prevValue: text("prev_value"),
  newValue: text("new_value"),
  detail: text("detail"),
}, (table) => [
    index("universe_history_security_idx").on(table.securityId, table.eventAt),
    index("universe_history_event_idx").on(table.event, table.eventAt),
    check("universe_history_event_check", sql`${table.event} IN ('baseline', 'added', 'removed', 'grade_change', 'ticker_change')`),
  ]);

// --- Attribute history accumulation (stage 4, migration 0039) ---
// Same diff-based interval accumulation as grade/universe history,
// widened to shares outstanding, market cap, index membership and
// sector/industry classification. Recording starts now, never
// backfilled: the first recording writes current values as a
// baseline and every earlier interval is "시점 정보 없음".
// shares_history is an interval (new row only when the reported
// count/concept/period changes); market_cap_history is a dated
// observation because cap moves with price daily, and it keeps the
// derivation method (nasdaq vendor vs shares_x_price) per row;
// index_membership_history intervals make additions/removals
// derivable (baseline valid_from is recording start, not the entry
// date); classification_history separates GICS (S&P list, members
// only) from the Nasdaq screener taxonomy. Recording logic lives in
// attribute-history.ts.
export const sharesHistory = sqliteTable("shares_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  sharesOutstanding: real("shares_outstanding").notNull(),
  sharesClass: text("shares_class"),
  sharesConcept: text("shares_concept"),
  periodEnd: text("period_end"), // instant date the count is as of
  filed: text("filed"), // filing date that reported it
  sourceUrl: text("source_url"),
  validFrom: integer("valid_from", { mode: "timestamp_ms" }).notNull(), // knowledge time
  validTo: integer("valid_to", { mode: "timestamp_ms" }), // null = current interval
  source: text("source").notNull(), // baseline|list_refresh|shares_collect|manual
}, (table) => [
    uniqueIndex("shares_history_current_idx").on(table.securityId)
      .where(sql`${table.validTo} IS NULL`),
    index("shares_history_security_idx").on(table.securityId, table.validFrom),
    index("shares_history_ticker_idx").on(table.ticker, table.validFrom),
    check("shares_history_value_check", sql`${table.sharesOutstanding} > 0`),
    check("shares_history_source_check", sql`${table.source} IN ('baseline', 'list_refresh', 'shares_collect', 'manual')`),
    check("shares_history_valid_window_check", sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`),
  ]);

export const marketCapHistory = sqliteTable("market_cap_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  asOfDate: text("as_of_date").notNull(), // observation date (screener/shares fetch)
  marketCap: real("market_cap").notNull(),
  marketCapSource: text("market_cap_source").notNull(), // nasdaq|shares_x_price
  sharesOutstanding: real("shares_outstanding"), // snapshot behind the observation
  recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    uniqueIndex("market_cap_history_security_date_idx").on(table.securityId, table.asOfDate),
    index("market_cap_history_date_idx").on(table.asOfDate),
    index("market_cap_history_ticker_idx").on(table.ticker, table.asOfDate),
    check("market_cap_history_value_check", sql`${table.marketCap} > 0`),
    check("market_cap_history_source_check", sql`${table.marketCapSource} IN ('nasdaq', 'shares_x_price')`),
  ]);

export const indexMembershipHistory = sqliteTable("index_membership_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  indexName: text("index_name").notNull(), // sp500 (only membership held)
  validFrom: integer("valid_from", { mode: "timestamp_ms" }).notNull(),
  validTo: integer("valid_to", { mode: "timestamp_ms" }), // null = current member
  source: text("source").notNull(), // baseline|list_refresh|manual
  detail: text("detail"),
}, (table) => [
    uniqueIndex("index_membership_history_current_idx").on(table.securityId, table.indexName)
      .where(sql`${table.validTo} IS NULL`),
    index("index_membership_history_security_idx").on(table.securityId, table.validFrom),
    check("index_membership_history_index_check", sql`${table.indexName} IN ('sp500')`),
    check("index_membership_history_source_check", sql`${table.source} IN ('baseline', 'list_refresh', 'manual')`),
    check("index_membership_history_valid_window_check", sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`),
  ]);

export const classificationHistory = sqliteTable("classification_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  securityId: integer("security_id").notNull().references(() => securities.securityId, { onDelete: "restrict" }),
  ticker: text("ticker").notNull(),
  taxonomy: text("taxonomy").notNull(), // gics|nasdaq
  sector: text("sector"),
  industry: text("industry"), // GICS sub-industry or Nasdaq industry
  validFrom: integer("valid_from", { mode: "timestamp_ms" }).notNull(),
  validTo: integer("valid_to", { mode: "timestamp_ms" }), // null = current interval
  source: text("source").notNull(), // baseline|list_refresh|manual
}, (table) => [
    uniqueIndex("classification_history_current_idx").on(table.securityId, table.taxonomy)
      .where(sql`${table.validTo} IS NULL`),
    index("classification_history_security_idx").on(table.securityId, table.taxonomy, table.validFrom),
    check("classification_history_taxonomy_check", sql`${table.taxonomy} IN ('gics', 'nasdaq')`),
    check("classification_history_source_check", sql`${table.source} IN ('baseline', 'list_refresh', 'manual')`),
    check("classification_history_valid_window_check", sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`),
    check("classification_history_value_check", sql`${table.sector} IS NOT NULL OR ${table.industry} IS NOT NULL`),
  ]);

// --- Listed universe: every Nasdaq-screener security + S&P 500 subset ---
// One row per ticker ever seen. `listed` = present in the latest Nasdaq
// screener download (all listed securities incl. preferred/warrants/
// units/funds); `inSp500`/`active` = current S&P 500 constituent (active
// kept as the historical name so existing S&P-scoped analysis keeps its
// scope). Rows are never deleted when a security delists or leaves the
// index, so stored price history keeps its provenance. Classification
// (core/extended/watch/excluded) applies to common equity + ADR only:
// preferred/warrant/unit/right/note/fund rows are inventoried but not
// graded, because their vendor market cap repeats the issuer cap.
// `provisionalGrade` uses the screener snapshot's single-day dollar
// volume (collection priority + initial display, labeled provisional);
// `grade`/`dollarVolume60` are the confirmed v1 classification from
// stored bars (60-trading-day median dollar volume). marketCap is the
// effective cap used everywhere: the Nasdaq screener's vendor figure
// when published (dual share classes each carry a near-total company
// cap, so cap weights are approximate), otherwise a derived cap =
// SEC-reported shares outstanding x latest price, filled for the
// ~335 equity securities the screener prints 0/no cap for (SPAC class
// A, closed-end funds, dual classes). marketCapSource distinguishes
// 'nasdaq' from 'shares_x_price'; the shares_* columns keep the
// concept/class/period/filed/source behind a derived cap so it is
// never presented as a vendor figure.
export const universeMembers = sqliteTable("universe_members", {
  symbol: text("symbol").primaryKey(), // constituent ticker, dot form (BRK.B)
  name: text("name").notNull(),
  sector: text("sector"), // GICS sector
  subIndustry: text("sub_industry"),
  cik: text("cik"),
  dateAdded: text("date_added"),
  marketCap: real("market_cap"), // USD, Nasdaq screener vendor figure
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
  priceFirstDate: text("price_first_date"),
  priceLastDate: text("price_last_date"),
  priceRows: integer("price_rows").notNull().default(0),
  priceBackfilledAt: integer("price_backfilled_at", { mode: "timestamp_ms" }),
  priceFetchedAt: integer("price_fetched_at", { mode: "timestamp_ms" }),
  priceError: text("price_error"),
  // SEC Company Facts progress, mirroring the price columns: every
  // constituent is collectable, batch collection walks members that have
  // never been attempted first, then the stalest attempt, so a member
  // with no XBRL facts or a failed fetch never blocks the queue.
  financialFactCount: integer("financial_fact_count").notNull().default(0),
  // Latest filed date among stored facts, maintained at collection time
  // (0022) so coverage lists never GROUP BY the multi-million-row
  // company_financials table just to render.
  financialLatestFiled: text("financial_latest_filed"),
  financialFetchedAt: integer("financial_fetched_at", { mode: "timestamp_ms" }),
  financialError: text("financial_error"),
  // Full listed-universe fields (0020). sector stays GICS (S&P list);
  // nasdaqSector/industry are the screener taxonomy for every security.
  listed: integer("listed", { mode: "boolean" }).notNull().default(false),
  inSp500: integer("in_sp500", { mode: "boolean" }).notNull().default(false),
  securityType: text("security_type"), // common|adr|preferred|warrant|unit|right|note|fund
  exchange: text("exchange"), // SEC company_tickers_exchange
  nasdaqSector: text("nasdaq_sector"),
  industry: text("industry"),
  country: text("country"),
  ipoYear: integer("ipo_year"),
  lastSale: real("last_sale"),
  dayVolume: real("day_volume"),
  dayChangePct: real("day_change_pct"),
  screenerAt: integer("screener_at", { mode: "timestamp_ms" }),
  provisionalGrade: text("provisional_grade"), // core|extended|watch|excluded|unclassified
  grade: text("grade"), // confirmed grade from stored 60d bars, null until computed
  dollarVolume60: real("dollar_volume_60"),
  gradeAsOf: text("grade_as_of"), // last bar date behind the confirmed grade
  // Shares-outstanding market-cap fallback (0021).
  marketCapSource: text("market_cap_source"), // nasdaq | shares_x_price | null
  sharesOutstanding: real("shares_outstanding"),
  sharesClass: text("shares_class"), // class label behind the share count, e.g. Class A / 전체 종류 합계
  sharesConcept: text("shares_concept"), // dei:EntityCommonStockSharesOutstanding | us-gaap:CommonStockSharesOutstanding | cef:OutstandingSecurityHeldShares
  sharesPeriodEnd: text("shares_period_end"), // instant date the share count is as of
  sharesFiled: text("shares_filed"), // filing date that reported it
  sharesSourceUrl: text("shares_source_url"), // SEC filing index / companyconcept URL
  sharesFetchedAt: integer("shares_fetched_at", { mode: "timestamp_ms" }),
  sharesError: text("shares_error"), // why no share count could be confirmed
  // P2-2b security master identity, stamped by syncSecurityMaster.
  // Null only between a list refresh inserting a new symbol and the
  // sync that immediately follows it.
  securityId: integer("security_id").references(() => securities.securityId, { onDelete: "set null" }),
}, (table) => [
    index("universe_members_security_id_idx").on(table.securityId),
    check("universe_members_security_type_check", sql`${table.securityType} IS NULL OR ${table.securityType} IN ('common', 'adr', 'preferred', 'warrant', 'unit', 'right', 'note', 'fund')`),
    check("universe_members_provisional_grade_check", sql`${table.provisionalGrade} IS NULL OR ${table.provisionalGrade} IN ('core', 'extended', 'watch', 'excluded', 'unclassified')`),
    check("universe_members_grade_check", sql`${table.grade} IS NULL OR ${table.grade} IN ('core', 'extended', 'watch', 'excluded', 'unclassified')`),
    check("universe_members_market_cap_source_check", sql`${table.marketCapSource} IS NULL OR ${table.marketCapSource} IN ('nasdaq', 'shares_x_price')`),
  ]);

// One row per completed news collection run: how many events were new,
// updated in place (deduplicated), or excluded (no valid source), plus
// the verification-level mix of what was stored. This is the evidence
// shown on Home/Sources and in the acceptance checks.
export const newsRuns = sqliteTable("news_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }).notNull(),
  inserted: integer("inserted").notNull(),
  updated: integer("updated").notNull(),
  excluded: integer("excluded").notNull(),
  totalAfter: integer("total_after").notNull(),
  verificationJson: text("verification_json"), // {LEVEL: count} of stored batch
  runNote: text("run_note"),
});

// --- V1.0: bills (Congress.gov connector), calendar, ALFRED vintages ---

// One row per bill from the custom.congress-gov Secure Vault connector.
// Stage is derived server-side from the full action list so introduced /
// committee / passed-one-chamber / passed-both / presented / signed /
// public-law / vetoed are never conflated.
export const bills = sqliteTable("bills", {
  id: text("id").primaryKey(), // "<congress>-<type-lower>-<number>"
  congress: integer("congress").notNull(),
  type: text("type").notNull(), // HR | S | HJRES | ...
  number: text("number").notNull(),
  title: text("title").notNull(),
  introducedDate: text("introduced_date"),
  originChamber: text("origin_chamber"),
  sponsorName: text("sponsor_name"),
  sponsorParty: text("sponsor_party"),
  sponsorState: text("sponsor_state"),
  committeesJson: text("committees_json"), // [{name, chamber}]
  policyArea: text("policy_area"),
  cosponsorsCount: integer("cosponsors_count"),
  latestActionDate: text("latest_action_date"),
  latestActionText: text("latest_action_text"),
  stage: text("stage").notNull(), // introduced|committee|passed_house|passed_senate|passed_both|presented|signed|law|vetoed|other
  actionsJson: text("actions_json"), // [{actionDate, text, type}]
  lawsJson: text("laws_json"),
  url: text("url").notNull(),
  updateDate: text("update_date"),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("bills_stage_check", sql`${table.stage} IN ('introduced', 'committee', 'passed_house', 'passed_senate', 'passed_both', 'presented', 'signed', 'law', 'vetoed', 'other')`),
  ]);

// Scheduled events from official sources. Times are stored as the
// source's Eastern date + HH:MM (America/New_York, DST handled at render
// and in startsAtUtc). Reschedules keep previousDate/changeNote instead
// of silently moving. Consensus is null unless a verified source
// provided it — never estimated.
export const calendarEvents = sqliteTable("calendar_events", {
  id: text("id").primaryKey(), // "<source>:<external key>"
  source: text("source").notNull(), // bls|bea|fed|census|eia|treasury|congress|earnings|fred
  kind: text("kind").notNull(), // indicator|fomc|fomc_minutes|auction|hearing|earnings|deadline
  titleKo: text("title_ko").notNull(),
  titleEn: text("title_en"),
  eventDate: text("event_date").notNull(), // YYYY-MM-DD in America/New_York
  eventTimeEt: text("event_time_et"), // HH:MM Eastern, null = date only
  startsAtUtc: text("starts_at_utc"), // ISO instant when time is known
  referencePeriod: text("reference_period"),
  confirmed: integer("confirmed", { mode: "boolean" }).notNull().default(true),
  sourceUrl: text("source_url").notNull(),
  relatedSeries: text("related_series"), // indicator series pk, e.g. bls:CUSR0000SA0
  consensusValue: real("consensus_value"),
  consensusNote: text("consensus_note"),
  previousDate: text("previous_date"),
  changeNote: text("change_note"),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("calendar_events_kind_check", sql`${table.kind} IN ('indicator', 'fomc', 'fomc_minutes', 'auction', 'hearing', 'earnings', 'deadline')`),
    check("calendar_events_source_check", sql`${table.source} IN ('bls', 'bea', 'fed', 'fedreg', 'census', 'eia', 'treasury', 'congress', 'earnings', 'finnhub', 'fred')`),
  ]);

// ALFRED vintage history: every value a period has ever carried, with
// the realtime window in which it was the known value. realtimeEnd
// 9999-12-31 = still current. First release = min realtimeStart.
export const indicatorVintages = sqliteTable(
  "indicator_vintages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    seriesPk: text("series_pk").notNull().references(() => indicatorSeries.id, { onDelete: "restrict" }),
    periodDate: text("period_date").notNull(),
    value: real("value").notNull(),
    realtimeStart: text("realtime_start").notNull(),
    realtimeEnd: text("realtime_end"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("vintage_series_period_start_idx").on(
      table.seriesPk,
      table.periodDate,
      table.realtimeStart,
    ),
  ],
);

// --- Operations: scheduled jobs, run history, weekly reports ---
// Job state is the pause/backoff control plane; runs are the evidence
// shown in Sources & Settings (success rate, new/updated counts, API
// call estimates, agent-task starts). Routine gate checks that skip
// (market closed, not due yet) only move lastCheckedAt, so run history
// stays a record of actual collection attempts.
export const operationJobState = sqliteTable("operation_job_state", {
  jobKey: text("job_key").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  autoPaused: integer("auto_paused", { mode: "boolean" }).notNull().default(false),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  pausedUntil: integer("paused_until", { mode: "timestamp_ms" }),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  // Lease/heartbeat (P0-3): the gate atomically claims a short
  // starting lease, startOperationRun extends it to the job timeout
  // as leaseOwner="run:<id>", progress steps move heartbeatAt, and
  // finishOperationRun releases it. An expired lease on a still-
  // "running" run means the execution died and may be resumed.
  // Rows also exist for "free-data" and per-source "freedata:<source>"
  // gate state, whose lastSuccessAt replaces the old settings
  // timestamps (settings mirror kept for one transition step).
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }),
  lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// P1-1 idempotency records: one row per idempotency key used by a
// destructive delete, an expensive collection, or a base64 ingest.
// payloadHash detects key reuse with different content; resultJson is
// replayed (flagged duplicate) instead of re-executing. Pruned after
// 30 days by server/src/idempotency.ts.
//
// P1 stabilization (2026-12-25): the row is claimed atomically BEFORE
// the handler body runs (status="in_progress" + ownerToken +
// leaseExpiresAt), so concurrent same-key requests cannot both
// execute. Only the claiming owner may move the row to
// completed/failed; an expired claim may be taken over, and the stale
// owner's late completion then matches no row. Rows written before
// this change carry status="completed" (migration default) with a
// null owner and replay exactly as before.
export const idempotencyRecords = sqliteTable("idempotency_records", {
  key: text("key").primaryKey(),
  action: text("action").notNull(),
  payloadHash: text("payload_hash").notNull(),
  resultJson: text("result_json"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  status: text("status").notNull().default("completed"),
  ownerToken: text("owner_token"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
}, (table) => [
  index("idempotency_records_created_idx").on(table.createdAt),
  check("idempotency_records_status_check",
    sql`${table.status} IN ('in_progress', 'completed', 'failed')`),
]);

// P1-3 recalculation snapshot cache: heavy analyses whose inputs only
// change at collection time (screener metrics, practitioner-market
// breadth/factors) store their computed payload with an input
// fingerprint. A matching fingerprint serves the snapshot instead of
// rescanning millions of bars/facts; computedAt is shown on screen as
// the calculation basis time. Derived data only — safe to drop.
export const analysisSnapshots = sqliteTable("analysis_snapshots", {
  cacheKey: text("cache_key").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  payloadJson: text("payload_json").notNull(),
  computedAt: integer("computed_at", { mode: "timestamp_ms" }).notNull(),
});

export const operationRuns = sqliteTable("operation_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobKey: text("job_key").notNull(),
  trigger: text("trigger").notNull(), // auto | manual | release | close | weekly
  status: text("status").notNull(), // running | succeeded | failed | blocked
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  summary: text("summary"),
  inserted: integer("inserted"),
  updated: integer("updated"),
  excluded: integer("excluded"),
  apiCalls: integer("api_calls"), // null = not countable (agent search etc.)
  agentTasks: integer("agent_tasks").notNull().default(0),
  error: text("error"),
  detailJson: text("detail_json"),
}, (table) => [
    check("operation_runs_status_check", sql`${table.status} IN ('running', 'succeeded', 'failed', 'blocked')`),
    check("operation_runs_trigger_check", sql`${table.trigger} IN ('auto', 'manual', 'release', 'close', 'weekly', 'bootstrap', 'ingest', 'scheduled')`),
  ]);

// P1 stabilization (2026-12-25): expected result parts of one
// operation run. A run whose collection finishes through several
// callbacks (calendar = FRED release dates + schedule agent,
// politics = Federal Register + Congress ingest, releases = BLS +
// BEA ingest) registers its parts at start; each callback records
// exactly its own part (primary key run+part makes a duplicate
// callback a no-op), and the run + job counters are finalized once,
// only when every part of that same run has arrived. A delayed
// callback from an older run therefore cannot finish, merge into,
// or move the counters of a newer run.
export const operationRunParts = sqliteTable("operation_run_parts", {
  runId: integer("run_id").notNull()
    .references(() => operationRuns.id, { onDelete: "cascade" }),
  partKey: text("part_key").notNull(),
  status: text("status").notNull().default("pending"),
  summary: text("summary"),
  inserted: integer("inserted"),
  updated: integer("updated"),
  excluded: integer("excluded"),
  error: text("error"),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
}, (table) => [
  primaryKey({ columns: [table.runId, table.partKey] }),
  check("operation_run_parts_status_check",
    sql`${table.status} IN ('pending', 'succeeded', 'failed')`),
]);

export const weeklyReports = sqliteTable("weekly_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weekKey: text("week_key").notNull().unique(), // KST Sunday date YYYY-MM-DD
  title: text("title").notNull(),
  snapshotJson: text("snapshot_json").notNull(),
  narrative: text("narrative"),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// --- V1.1 historical expansion ---

// Daily OHLCV, primarily from the Nasdaq official API (full listed
// history where the vendor provides it); Yahoo/finance rows are
// gap-fill only for dates no official bar covers. Close is the
// vendor's published close; dividend
// adjustment / total return are NOT provided by this source and are never
// synthesized. Index levels live separately as FRED series (SP500/DJIA/
// NASDAQCOM); ETF proxies stay in quotes/price_history under their ticker.
export const priceHistory = sqliteTable(
  "price_history",
  {
    symbol: text("symbol").notNull(),
    date: text("date").notNull(), // YYYY-MM-DD trading day
    open: real("open"),
    high: real("high"),
    low: real("low"),
    close: real("close").notNull(),
    volume: real("volume"),
    source: text("source").notNull(), // nasdaq | yahoo | finance (gap-fill)
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  // P0-4: source is part of the key, so an official Nasdaq bar and a
  // gap-fill bar for the same day coexist instead of overwriting.
  (table) => [uniqueIndex("price_history_symbol_date_source_idx").on(table.symbol, table.date, table.source)],
);

// Canonical daily bars (P0-4): one row per (symbol, date) chosen by
// source priority nasdaq > yahoo > finance > other, then latest
// fetched_at. Every price read goes through this view; writes go to
// price_history. Definition must match migration 0027.
export const priceHistoryCanonical = sqliteView("price_history_canonical", {
  symbol: text("symbol").notNull(),
  date: text("date").notNull(),
  open: real("open"),
  high: real("high"),
  low: real("low"),
  close: real("close").notNull(),
  volume: real("volume"),
  source: text("source").notNull(),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
}).as(sql`
  SELECT p.symbol, p.date, p.open, p.high, p.low, p.close, p.volume,
         p.source, p.fetched_at
  FROM price_history p
  WHERE NOT EXISTS (
    SELECT 1 FROM price_history q
    WHERE q.symbol = p.symbol AND q.date = p.date
      AND (
        (CASE q.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                       WHEN 'finance' THEN 2 ELSE 3 END)
        <
        (CASE p.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                       WHEN 'finance' THEN 2 ELSE 3 END)
        OR (
          (CASE q.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                         WHEN 'finance' THEN 2 ELSE 3 END)
          =
          (CASE p.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                         WHEN 'finance' THEN 2 ELSE 3 END)
          AND (q.fetched_at > p.fetched_at
               OR (q.fetched_at = p.fetched_at AND q.source < p.source))
        )
      )
  )
`);

// SEC XBRL Company Facts: one row per reported fact. The same period can
// appear multiple times (original filing + amendments/restatements);
// filed/accession distinguish them, so revisions are preserved, not merged.
// periodStart is part of the fact identity: one filing reports the annual,
// year-to-date and individual-quarter facts for the same period end, and
// omitting the start date from the unique key made them overwrite each
// other (the V1.2 root cause). periodStartKey is the non-null form
// (COALESCE(period_start, '')) used by the unique index because SQLite
// treats NULLs as distinct; it is kept in the normalized schema for the
// same reason.
//
// Normalization (2026-12-21 design v2, migration 0023): repeated text
// (concept/taxonomy/labels, accession/form/filed/source_url, unit) moves
// to concept_dict / filing_dict / unit_dict and the fact table keeps
// dictionary ids. This definition is the POST-swap shape of
// company_financials (the runtime chunk migration copies into
// company_financials_v2, verifies, then renames v2 to company_financials
// and the old table to company_financials_old). Before the swap the live
// table still has the old columns; the only drizzle column read from it
// anywhere is ticker (frozen research/institute counts), which exists in
// both shapes. All other reads/writes go through financials-store.ts,
// which switches on the normalization state. The company_financials_compat
// view reproduces the old 19 columns in both phases.
export const companyFinancials = sqliteTable(
  "company_financials",
  {
    id: integer("id").primaryKey(),
    ticker: text("ticker").notNull(),
    conceptId: integer("concept_id").notNull(),
    unitId: integer("unit_id").notNull(),
    periodEnd: text("period_end").notNull(),
    periodStart: text("period_start"),
    periodStartKey: text("period_start_key").notNull().default(""),
    fiscalYear: integer("fiscal_year"),
    fiscalPeriod: text("fiscal_period"), // FY | Q1..Q4
    filingId: integer("filing_id").notNull(),
    value: real("value").notNull(),
    frame: text("frame"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("company_financials_v2_dedupe_idx").on(
      table.ticker,
      table.conceptId,
      table.unitId,
      table.periodStartKey,
      table.periodEnd,
      table.filingId,
    ),
  ],
);

// Concept dictionary. Identity is (taxonomy, concept, concept_label):
// company-extension concepts can carry different labels per company, so
// the label is part of the key. label_ko joins the unique index only so
// a conflicting Korean label for the same identity splits into its own
// row instead of being silently overwritten (design v2).
export const conceptDict = sqliteTable("concept_dict", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  taxonomy: text("taxonomy"), // us-gaap | dei | ...
  concept: text("concept").notNull(),
  conceptLabel: text("concept_label"),
  labelKo: text("label_ko").notNull(),
}, (table) => [
    uniqueIndex("concept_dict_identity_idx").on(sql`COALESCE(${table.taxonomy}, '')`, table.concept, sql`COALESCE(${table.conceptLabel}, '')`, table.labelKo),
  ]);

// Filing dictionary. ticker deliberately stays on the fact table: the
// same accession can be attached to several tickers (ticker changes,
// dual listings) and its source_url embeds the CIK, so accession alone
// is not a safe identity; the unique key is the full
// (accession, form, filed, source_url) tuple.
export const filingDict = sqliteTable("filing_dict", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accession: text("accession").notNull(),
  form: text("form"),
  filed: text("filed").notNull(),
  sourceUrl: text("source_url"), // EDGAR filing index for the accession
}, (table) => [
    uniqueIndex("filing_dict_identity_idx").on(table.accession, sql`COALESCE(${table.form}, '')`, table.filed, sql`COALESCE(${table.sourceUrl}, '')`),
  ]);

export const unitDict = sqliteTable("unit_dict", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  unit: text("unit").notNull(), // USD | shares | USD/shares
}, (table) => [
    uniqueIndex("unit_dict_unit_idx").on(table.unit),
  ]);

// Single-row state machine for the runtime normalization migration
// (status: not_started|running|complete|failed; phase: copy|verify|
// delta|finalize). Chunk progress, lease and verification evidence live
// here so an interrupted chunk resumes instead of restarting.
export const financialsNormalizationState = sqliteTable(
  "financials_normalization_state",
  {
    id: integer("id").primaryKey(),
    status: text("status").notNull().default("not_started"),
    phase: text("phase").notNull().default("copy"),
    cursorTicker: text("cursor_ticker"),
    tickersTotal: integer("tickers_total").notNull().default(0),
    tickersDone: integer("tickers_done").notNull().default(0),
    rowsCopied: integer("rows_copied").notNull().default(0),
    chunkFailures: integer("chunk_failures").notNull().default(0),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
    detailJson: text("detail_json"),
    error: text("error"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  }, (table) => [
    check("financials_normalization_state_status_check", sql`${table.status} IN ('not_started', 'running', 'complete', 'failed')`),
    check("financials_normalization_state_phase_check", sql`${table.phase} IN ('copy', 'verify', 'delta', 'finalize', 'done')`),
  ]);

// Curated post-2000 historical events with primary-source links.
export const historicalEvents = sqliteTable("historical_events", {
  id: text("id").primaryKey(),
  eventDate: text("event_date").notNull(),
  firstPublicDate: text("first_public_date"),
  category: text("category").notNull(), // recession|crisis|monetary|inflation|legislation|trade|geopolitics
  titleKo: text("title_ko").notNull(),
  institution: text("institution"),
  descriptionKo: text("description_ko").notNull(),
  sourceUrl: text("source_url").notNull(),
  sourceName: text("source_name"),
  verification: text("verification").notNull(),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("historical_events_category_check", sql`${table.category} IN ('recession', 'crisis', 'monetary', 'inflation', 'legislation', 'trade', 'geopolitics')`),
  ]);

// Backfill checkpoint/control plane, separate from routine refresh jobs.
// checkpoint records completed chunks so an interrupted backfill resumes
// instead of restarting; counts_json keeps before/after evidence.
export const backfillJobs = sqliteTable("backfill_jobs", {
  jobKey: text("job_key").primaryKey(),
  provider: text("provider").notNull(),
  status: text("status").notNull(), // running|succeeded|partial|failed
  checkpoint: text("checkpoint"),
  detailJson: text("detail_json"),
  countsJson: text("counts_json"),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  error: text("error"),
}, (table) => [
    check("backfill_jobs_status_check", sql`${table.status} IN ('running', 'succeeded', 'partial', 'failed')`),
  ]);

// Research reports generated deterministically from stored observations.
// payload_json is the complete auditable report bundle (findings carry
// series/date/value/source evidence); audit_json records the self-audit
// checks run against the same stored rows at generation time. Reports are
// snapshots: regenerating creates a new row instead of rewriting history.
export const researchReports = sqliteTable("research_reports", {
  id: text("id").primaryKey(), // "<type>:<generatedAt ISO>"
  reportType: text("report_type").notNull(), // daily | macro | risk | bundle
  title: text("title").notNull(),
  asOf: text("as_of").notNull(), // latest market observation date used
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
  payloadJson: text("payload_json").notNull(),
  auditJson: text("audit_json").notNull(),
  dataFingerprint: text("data_fingerprint").notNull(),
}, (table) => [
    check("research_reports_report_type_check", sql`${table.reportType} IN ('daily', 'macro', 'risk', 'bundle')`),
  ]);

// Full data-coverage audit: source range vs stored range per series,
// missing segments, duplicates, revision preservation, limitation and
// the diagnosed cause of any shortfall.
export const coverageAudit = sqliteTable("coverage_audit", {
  seriesPk: text("series_pk").primaryKey(),
  provider: text("provider").notNull(),
  titleKo: text("title_ko").notNull(),
  definitionKo: text("definition_ko"),
  unit: text("unit"),
  frequency: text("frequency"),
  sourceFirst: text("source_first"),
  sourceLast: text("source_last"),
  sourceCount: integer("source_count"),
  storedFirst: text("stored_first"),
  storedLast: text("stored_last"),
  storedCount: integer("stored_count").notNull(),
  coveragePct: real("coverage_pct"),
  missingJson: text("missing_json"),
  duplicateCount: integer("duplicate_count").notNull(),
  revisionPreserved: integer("revision_preserved", { mode: "boolean" }).notNull(),
  limitation: text("limitation"),
  cause: text("cause"),
  canBackfill: integer("can_backfill", { mode: "boolean" }).notNull(),
  auditedAt: integer("audited_at", { mode: "timestamp_ms" }).notNull(),
});

// --- Institutional Research Engine ---
// Engine runs are immutable snapshots of deterministic computations over
// stored rows (payload carries every study table, diagnostic and audit
// figure). Hypotheses record question/mechanism/method/competing
// explanation/result/counter-evidence; forecasts are append-only — the
// predicted value, creation time and data vintage are never edited after
// creation, only the realized actual and its error are recorded later.
export const instituteRuns = sqliteTable("institute_runs", {
  id: text("id").primaryKey(),
  asOf: text("as_of").notNull(),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
  payloadJson: text("payload_json").notNull(),
  dataFingerprint: text("data_fingerprint").notNull(),
});

export const researchHypotheses = sqliteTable("research_hypotheses", {
  id: text("id").primaryKey(), // e.g. H-A1
  study: text("study").notNull(), // A..E or custom
  question: text("question").notNull(),
  priorResearch: text("prior_research").notNull(),
  mechanism: text("mechanism").notNull(),
  requiredData: text("required_data").notNull(),
  method: text("method").notNull(),
  competing: text("competing").notNull(),
  result: text("result"),
  counterEvidence: text("counter_evidence"),
  failureCause: text("failure_cause"),
  uncertainty: text("uncertainty"),
  status: text("status").notNull().default("testing"), // testing|supported|rejected|inconclusive
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_hypotheses_status_check", sql`${table.status} IN ('testing', 'supported', 'rejected', 'inconclusive')`),
  ]);

export const researchForecasts = sqliteTable("research_forecasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  hypothesisId: text("hypothesis_id").references(() => researchHypotheses.id, { onDelete: "set null" }),
  targetLabel: text("target_label").notNull(),
  targetSeries: text("target_series"),
  horizonDate: text("horizon_date").notNull(),
  predictedValue: real("predicted_value").notNull(),
  unit: text("unit").notNull(),
  basis: text("basis").notNull(),
  vintageNote: text("vintage_note").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  actualValue: real("actual_value"),
  actualDate: text("actual_date"),
  evaluatedAt: integer("evaluated_at", { mode: "timestamp_ms" }),
  error: real("error"), // actual - predicted
  absError: real("abs_error"),
});

// --- Research Intelligence: audit snapshots, autonomous questions,
// --- structured experience (incl. failure memory), A–E benchmark.
// Experience confidence distinguishes a single case from repeated
// verification; a single failure never rewrites a general rule.
export const researchExperience = sqliteTable("research_experience", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(), // success_method|failed_model|refuted_hypothesis|data_limit|calc_error|correction
  title: text("title").notNull(),
  detail: text("detail").notNull(),
  evidence: text("evidence").notNull(),
  applicability: text("applicability").notNull(),
  tags: text("tags").notNull(), // comma-separated search tags
  sourceRef: text("source_ref"),
  confidence: text("confidence").notNull().default("single_case"), // single_case|repeated|counterexample_checked
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_experience_kind_check", sql`${table.kind} IN ('success_method', 'failed_model', 'refuted_hypothesis', 'data_limit', 'calc_error', 'correction')`),
    check("research_experience_confidence_check", sql`${table.confidence} IN ('single_case', 'repeated', 'counterexample_checked')`),
  ]);

export const researchQuestions = sqliteTable("research_questions", {
  id: text("id").primaryKey(),
  phenomenon: text("phenomenon").notNull(),
  question: text("question").notNull(),
  competingHypotheses: text("competing_hypotheses").notNull(),
  method: text("method").notNull(),
  result: text("result"),
  counterEvidence: text("counter_evidence"),
  uncertainty: text("uncertainty"),
  followUp: text("follow_up"),
  status: text("status").notNull().default("testing"), // discovered|testing|supported|rejected|inconclusive
  evidenceJson: text("evidence_json"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_questions_status_check", sql`${table.status} IN ('discovered', 'testing', 'supported', 'rejected', 'inconclusive')`),
  ]);

// Benchmark problems are split into eval (never used for improvement)
// and dev (improvement) sets. Expected answers for numeric problems are
// computed from stored data at run time and frozen into each run row.
export const benchmarkProblems = sqliteTable("benchmark_problems", {
  id: text("id").primaryKey(),
  setType: text("set_type").notNull(), // eval|dev
  category: text("category").notNull(),
  prompt: text("prompt").notNull(),
  expected: text("expected").notNull(),
  dataRef: text("data_ref"),
  difficulty: text("difficulty").notNull().default("medium"),
  // V2 generated problems: template + parameters + seed + tolerance +
  // frozen expected value. Server-side only — never returned to the
  // client, so the eval answer cannot leak into the UI or prompts.
  generatorJson: text("generator_json"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("benchmark_problems_set_type_check", sql`${table.setType} IN ('eval', 'dev')`),
    check("benchmark_problems_difficulty_check", sql`${table.difficulty} IN ('easy', 'medium', 'hard')`),
  ]);

// One frozen experiment round. The manifest pins the problem text and
// expected values/rubrics, the as-of date, the sufficient data packet,
// the relevant data snapshot, the isolated memory snapshot, system tool
// allowlists, prompt/tool versions and the independent expected-value
// check. Cells from different experiments are never pooled for ablation.
export const benchmarkExperiments = sqliteTable("benchmark_experiments", {
  id: text("id").primaryKey(),
  runLabel: text("run_label").notNull().unique(),
  protocol: text("protocol").notNull(), // v3
  status: text("status").notNull(), // prepared|running|complete|partial|invalid
  asOf: text("as_of").notNull(),
  problemIdsJson: text("problem_ids_json").notNull(),
  manifestJson: text("manifest_json").notNull(),
  manifestHash: text("manifest_hash").notNull(),
  expectedCells: integer("expected_cells").notNull(),
  completedCells: integer("completed_cells").notNull().default(0),
  failureSummaryJson: text("failure_summary_json"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
    check("benchmark_experiments_status_check", sql`${table.status} IN ('prepared', 'running', 'complete', 'partial', 'invalid')`),
  ]);

export const benchmarkRuns = sqliteTable(
  "benchmark_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runLabel: text("run_label").notNull(),
    problemId: text("problem_id").notNull().references(() => benchmarkProblems.id, { onDelete: "restrict" }),
    system: text("system").notNull(), // A|B|C|D|E
    answer: text("answer").notNull(),
    numericAnswer: real("numeric_answer"),
    expectedValue: real("expected_value"),
    numericCorrect: integer("numeric_correct", { mode: "boolean" }),
    scoresJson: text("scores_json"),
    graderNote: text("grader_note"),
    // V2/V3 protocol: identical execution conditions across systems,
    // draft (pre-verification) answer kept so verification error change
    // is measurable, tool-call count and prompt hash recorded per cell.
    protocol: text("protocol").notNull().default("legacy"), // legacy|v2|v3
    draftNumericAnswer: real("draft_numeric_answer"),
    draftCorrect: integer("draft_correct", { mode: "boolean" }),
    toolCalls: integer("tool_calls"),
    durationMs: integer("duration_ms"),
    promptHash: text("prompt_hash"),
    conditionsJson: text("conditions_json"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    // V3 experiment validity fields. The unique index on
    // (experiment_id, problem_id, system) makes duplicate execution a
    // database-level impossibility rather than a check-then-insert race.
    experimentId: text("experiment_id").references(() => benchmarkExperiments.id, { onDelete: "restrict" }),
    agentRunId: text("agent_run_id").references(() => researchAgentRuns.id, { onDelete: "set null" }),
    answerUnit: text("answer_unit"),
    draftAnswer: text("draft_answer"),
    draftUnit: text("draft_unit"),
    evidenceJson: text("evidence_json"),
    memoryHitsJson: text("memory_hits_json"),
    modelCalls: integer("model_calls"),
    costJson: text("cost_json"),
    failureClass: text("failure_class"),
    failureDetail: text("failure_detail"),
    gradingJson: text("grading_json"),
  },
  (table) => [
    uniqueIndex("benchmark_runs_experiment_cell_idx").on(
      table.experimentId, table.problemId, table.system,
    ),
    check("benchmark_runs_system_check", sql`${table.system} IN ('A', 'B', 'C', 'D', 'E')`),
    check("benchmark_runs_protocol_check", sql`${table.protocol} IN ('legacy', 'v2', 'v3', 'v3.0')`),
  ],
);

// Improvement candidates derived from classified pilot failures. A
// candidate is only a proposal until it is tried on dev problems and
// then evaluated on previously unused eval problems; non-improving
// changes stay recorded with their failure analysis.
export const researchImprovementCandidates = sqliteTable("research_improvement_candidates", {
  id: text("id").primaryKey(),
  experimentId: text("experiment_id").references(() => benchmarkExperiments.id, { onDelete: "set null" }),
  failureClass: text("failure_class").notNull(),
  title: text("title").notNull(),
  hypothesis: text("hypothesis").notNull(),
  devExperiment: text("dev_experiment").notNull(),
  evalCriterion: text("eval_criterion").notNull(),
  status: text("status").notNull().default("proposed"),
  // proposed|dev_testing|dev_no_improvement|eval_testing|supported|rejected|inconclusive
  result: text("result"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_improvement_candidates_status_check", sql`${table.status} IN ('proposed', 'dev_testing', 'dev_no_improvement', 'eval_testing', 'supported', 'rejected', 'inconclusive')`),
  ]);

// --- Autonomous research agent runs (append-only, versioned) ---
// One row per agent execution: the question, every tool call the model
// chose (with arguments and deterministic results), retrieved memory,
// the pre-verification draft, the verification critique and the final
// answer. Rerunning creates a new version linked to its parent; past
// evidence is never overwritten.
export const researchAgentRuns = sqliteTable("research_agent_runs", {
  id: text("id").primaryKey(),
  mode: text("mode").notNull(), // research|discovery|benchmark|reproduction
  question: text("question").notNull(),
  status: text("status").notNull(), // succeeded|failed
  parentRunId: text("parent_run_id").references((): AnySQLiteColumn => researchAgentRuns.id, { onDelete: "set null" }),
  version: integer("version").notNull().default(1),
  asOf: text("as_of"), // point-in-time cutoff YYYY-MM-DD, null = latest
  traceJson: text("trace_json").notNull(),
  memoryHitsJson: text("memory_hits_json"),
  draftAnswer: text("draft_answer"),
  draftNumeric: real("draft_numeric"),
  finalAnswer: text("final_answer"),
  finalNumeric: real("final_numeric"),
  numericUnit: text("numeric_unit"),
  verificationJson: text("verification_json"),
  hypothesesJson: text("hypotheses_json"),
  toolCalls: integer("tool_calls").notNull().default(0),
  durationMs: integer("duration_ms"),
  dataFingerprint: text("data_fingerprint").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_agent_runs_mode_check", sql`${table.mode} IN ('research', 'discovery', 'benchmark', 'reproduction')`),
    check("research_agent_runs_status_check", sql`${table.status} IN ('succeeded', 'failed')`),
  ]);

// Version history for research entities (hypotheses, questions): a
// snapshot is stored before every update so past evidence and research
// state survive later edits.
export const researchVersions = sqliteTable("research_versions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  entityType: text("entity_type").notNull(), // hypothesis|question
  entityId: text("entity_id").notNull(),
  version: integer("version").notNull(),
  snapshotJson: text("snapshot_json").notNull(),
  changeNote: text("change_note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("research_versions_entity_type_check", sql`${table.entityType} IN ('hypothesis', 'question', 'experience')`),
  ]);

export const intelligenceAudits = sqliteTable("intelligence_audits", {
  id: text("id").primaryKey(),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
  payloadJson: text("payload_json").notNull(),
  dataFingerprint: text("data_fingerprint").notNull(),
});

// --- Phase 3·4 empirical research ---
// Policy comparison, experience-transfer and independent-evaluation
// experiments are frozen like the v3 pilot (manifest hash, as-of,
// snapshots, memory snapshot, prompt/tool/policy versions) but kept in
// separate tables so the pilot record is never rewritten. Cells are
// append-only with a unique (experiment, problem, condition) index;
// reviews (semantic grading, failure reclassification) accumulate
// beside the automatic scores instead of replacing them; reports are
// immutable snapshots, including experiments with no improvement.
export const empiricalExperiments = sqliteTable("empirical_experiments", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(), // policy|transfer|independent_eval
  runLabel: text("run_label").notNull().unique(),
  status: text("status").notNull(), // prepared|partial|complete
  asOf: text("as_of").notNull(),
  manifestJson: text("manifest_json").notNull(),
  manifestHash: text("manifest_hash").notNull(),
  expectedCells: integer("expected_cells").notNull(),
  completedCells: integer("completed_cells").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
    check("empirical_experiments_kind_check", sql`${table.kind} IN ('policy', 'transfer', 'independent_eval')`),
    check("empirical_experiments_status_check", sql`${table.status} IN ('prepared', 'partial', 'complete')`),
  ]);

export const empiricalCells = sqliteTable(
  "empirical_cells",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    experimentId: text("experiment_id").notNull().references(() => empiricalExperiments.id, { onDelete: "restrict" }),
    problemId: text("problem_id").notNull(),
    condition: text("condition").notNull(), // policy or memory condition
    answer: text("answer").notNull(),
    draftAnswer: text("draft_answer"),
    numericAnswer: real("numeric_answer"),
    answerUnit: text("answer_unit"),
    expectedValue: real("expected_value"),
    correct: integer("correct", { mode: "boolean" }).notNull(),
    score: real("score").notNull(), // 0..1 (numeric correct=1, rubric fraction)
    failureClass: text("failure_class"),
    failureDetail: text("failure_detail"),
    evidenceJson: text("evidence_json"),
    memoryHitsJson: text("memory_hits_json"),
    modelCalls: integer("model_calls").notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0),
    durationMs: integer("duration_ms"),
    promptHash: text("prompt_hash"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("empirical_cells_unique_idx").on(
      table.experimentId, table.problemId, table.condition,
    ),
    check("empirical_cells_score_range_check", sql`${table.score} BETWEEN 0 AND 1`),
  ],
);

export const empiricalReviews = sqliteTable(
  "empirical_reviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    cellRef: text("cell_ref").notNull(), // pilot:<problem>:<system> | empirical:<cellId>
    reviewKind: text("review_kind").notNull(), // semantic|failure_reclassification
    verdict: text("verdict").notNull(),
    score: real("score"),
    detailJson: text("detail_json").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("empirical_reviews_unique_idx").on(table.cellRef, table.reviewKind),
    check("empirical_reviews_review_kind_check", sql`${table.reviewKind} IN ('semantic', 'failure_reclassification')`),
  ],
);

export const empiricalReports = sqliteTable("empirical_reports", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  payloadJson: text("payload_json").notNull(),
  dataFingerprint: text("data_fingerprint").notNull(),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
});

// --- P0/P1 detail roadmap (0024) ---
// Adjusted prices and corporate actions are stored separately from the
// vendor close in price_history: total return is computed only where a
// source actually published an adjusted close, never synthesized from
// the unadjusted close. The SEC stream is the all-filer current-filings
// feed (distinct from per-company submissions in filings). Quarantine
// reviews record a human disposition beside the gate verdict; a review
// never releases or alters the gate. Portfolio transactions are the
// user's own ledger (buys/sells/cash/dividends/fees); holdings and cash
// are derived, not stored as a second source of truth.
export const adjustedPrices = sqliteTable(
  "adjusted_prices",
  {
    symbol: text("symbol").notNull(),
    date: text("date").notNull(),
    close: real("close"),
    adjClose: real("adj_close").notNull(),
    dividend: real("dividend"),
    splitFactor: real("split_factor"),
    source: text("source").notNull(), // yahoo-chart | nasdaq-dividend-calendar
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("adjusted_prices_symbol_date_source_idx").on(table.symbol, table.date, table.source),
    check("adjusted_prices_source_check", sql`${table.source} IN ('yahoo-chart', 'nasdaq-dividend-calendar')`),
  ],
);

export const corporateActions = sqliteTable(
  "corporate_actions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").notNull(),
    eventDate: text("event_date").notNull(),
    actionType: text("action_type").notNull(), // dividend | split
    amount: real("amount"),
    ratio: real("ratio"),
    source: text("source").notNull(),
    sourceUrl: text("source_url"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("corporate_actions_unique_idx").on(table.symbol, table.eventDate, table.actionType, table.source),
    check("corporate_actions_action_type_check", sql`${table.actionType} IN ('dividend', 'split')`),
  ],
);

export const secFilingStream = sqliteTable(
  "sec_filing_stream",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accessionNumber: text("accession_number").notNull(),
    cik: text("cik").notNull(),
    ticker: text("ticker"),
    companyName: text("company_name"),
    form: text("form").notNull(),
    filedAt: text("filed_at"),
    acceptanceDatetime: text("acceptance_datetime"),
    title: text("title"),
    items: text("items"),
    indexUrl: text("index_url").notNull(),
    documentUrl: text("document_url"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("sec_filing_stream_unique_idx").on(table.accessionNumber, table.cik, table.form)],
);

export const quarantineReviews = sqliteTable("quarantine_reviews", {
  itemKey: text("item_key").primaryKey(),
  symbol: text("symbol").notNull(),
  metric: text("metric").notNull(),
  metricLabelKo: text("metric_label_ko").notNull(),
  value: real("value"),
  gateStatus: text("gate_status").notNull(), // caution | quarantined (gate verdict, immutable here)
  reasonsJson: text("reasons_json").notNull(),
  sourceSurface: text("source_surface").notNull(), // screener | practitioner
  asOf: text("as_of"),
  reviewState: text("review_state").notNull().default("pending"),
  note: text("note"),
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("quarantine_reviews_gate_status_check", sql`${table.gateStatus} IN ('caution', 'quarantined')`),
    check("quarantine_reviews_source_surface_check", sql`${table.sourceSurface} IN ('screener', 'practitioner')`),
  ]);

export const portfolioTransactions = sqliteTable("portfolio_transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tradeDate: text("trade_date").notNull(),
  symbol: text("symbol"),
  kind: text("kind").notNull(), // buy|sell|dividend|fee|deposit|withdrawal|interest|tax
  quantity: real("quantity"),
  price: real("price"),
  amountUsd: real("amount_usd").notNull(), // signed cash impact in USD
  feeUsd: real("fee_usd").notNull().default(0),
  fxRate: real("fx_rate"), // KRW per USD at trade time when entered/known
  note: text("note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    check("portfolio_transactions_kind_check", sql`${table.kind} IN ('buy', 'sell', 'dividend', 'fee', 'deposit', 'withdrawal', 'interest', 'tax')`),
  ]);

// Deliberately NOT source-keyed (P0-4 decision): a manual tag promotes
// the auto tag for the same (event, ticker), auto recompute replaces
// only auto rows, and removing a tag must remove it outright —
// coexisting auto+manual rows would double-count and resurrect
// removed tags.
export const newsTickerTags = sqliteTable(
  "news_ticker_tags",
  {
    eventId: integer("event_id").notNull().references(() => newsEvents.id, { onDelete: "cascade" }),
    ticker: text("ticker").notNull(),
    source: text("source").notNull(), // auto | manual
    confidence: real("confidence"),
    evidence: text("evidence"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("news_ticker_tags_unique_idx").on(table.eventId, table.ticker),
    check("news_ticker_tags_source_check", sql`${table.source} IN ('auto', 'manual')`),
    check("news_ticker_tags_confidence_range_check", sql`${table.confidence} IS NULL OR ${table.confidence} BETWEEN 0 AND 1`),
  ],
);

export const chartAnnotations = sqliteTable("chart_annotations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull(),
  date: text("date").notNull(),
  price: real("price"),
  label: text("label").notNull(),
  note: text("note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// Deliberately NOT source-keyed (P0-4 decision): FiscalData history
// and TreasuryDirect recent results are field-merged into one record
// per auction (nulls never overwrite), because neither source alone
// carries every field for recent auctions. Splitting by source would
// fragment the record; both are official Treasury surfaces.
export const treasuryAuctions = sqliteTable(
  "treasury_auctions",
  {
    cusip: text("cusip").notNull(),
    auctionDate: text("auction_date").notNull(),
    securityType: text("security_type"),
    securityTerm: text("security_term"),
    issueDate: text("issue_date"),
    maturityDate: text("maturity_date"),
    offeringAmount: real("offering_amount"),
    highYield: real("high_yield"),
    highDiscountRate: real("high_discount_rate"),
    bidToCover: real("bid_to_cover"),
    totalAccepted: real("total_accepted"),
    indirectAccepted: real("indirect_accepted"),
    directAccepted: real("direct_accepted"),
    dealerAccepted: real("dealer_accepted"),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("treasury_auctions_unique_idx").on(table.cusip, table.auctionDate)],
);

// P0-4: asOf is part of the unique key, so each consensus revision is
// a preserved snapshot; screens read the latest asOf per
// (symbol, period, source) and can show the revision history.
// P2-2d (migration 0033): security_id links each snapshot to the
// security master through the current ticker interval; symbols with
// no confirmed ticker interval stay null rather than being guessed.
// Point-in-time reads pick the latest revision with as_of <= cutoff.
export const consensusSnapshots = sqliteTable(
  "consensus_snapshots",
  {
    symbol: text("symbol").notNull(),
    period: text("period").notNull(),
    reportDate: text("report_date"),
    epsEstimate: real("eps_estimate"),
    revenueEstimate: real("revenue_estimate"),
    epsActual: real("eps_actual"),
    revenueActual: real("revenue_actual"),
    source: text("source").notNull(),
    asOf: integer("as_of", { mode: "timestamp_ms" }).notNull(),
    securityId: integer("security_id").references(() => securities.securityId, { onDelete: "set null" }),
  },
  (table) => [
    uniqueIndex("consensus_snapshots_unique_idx").on(table.symbol, table.period, table.source, table.asOf),
    index("consensus_snapshots_security_id_idx").on(table.securityId),
    index("consensus_snapshots_symbol_as_of_idx").on(table.symbol, table.asOf),
  ],
);

// P0-4: fetchedAt is part of the unique key, so chain snapshots
// accumulate instead of keeping only the latest per expiry.
export const optionChainSnapshots = sqliteTable(
  "option_chain_snapshots",
  {
    symbol: text("symbol").notNull(),
    expiry: text("expiry").notNull(),
    underlyingPrice: real("underlying_price"),
    payloadJson: text("payload_json").notNull(),
    source: text("source").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("option_chain_snapshots_unique_idx").on(table.symbol, table.expiry, table.source, table.fetchedAt)],
);

// --- Free official data expansion (2026-12-21) ---
// FINRA short interest / daily short volume, SEC Form 4 insider trades
// and 13F institutional holdings, CFTC COT, CBOE VIX term structure,
// EIA natural-gas storage, NY Fed reference rates + SOMA holdings, and
// House PTR filing index. Every row carries its source and fetch time;
// a failed collection never deletes stored rows. Limits verified
// 2026-12-21: CBOE delayed option chains are Cloudflare-blocked from
// this environment, EIA petroleum weekly files are Akamai-blocked and
// the EIA API needs a key (crude/gasoline/distillate stocks ride the
// existing FRED channel as EIA series), and House PTR transaction
// detail lives inside PDFs so only the official filing index + 원문
// link is stored.

export const shortInterest = sqliteTable(
  "short_interest",
  {
    symbol: text("symbol").notNull(),
    settlementDate: text("settlement_date").notNull(),
    issueName: text("issue_name"),
    exchangeCode: text("exchange_code"),
    marketClass: text("market_class"),
    currentShort: real("current_short").notNull(),
    previousShort: real("previous_short"),
    avgDailyVolume: real("avg_daily_volume"),
    daysToCover: real("days_to_cover"),
    changePct: real("change_pct"),
    source: text("source").notNull(), // finra-short-interest
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("short_interest_symbol_date_source_idx").on(table.symbol, table.settlementDate, table.source)],
);

export const shortVolumeDaily = sqliteTable(
  "short_volume_daily",
  {
    symbol: text("symbol").notNull(),
    date: text("date").notNull(),
    shortVolume: real("short_volume").notNull(),
    shortExemptVolume: real("short_exempt_volume"),
    totalVolume: real("total_volume").notNull(),
    shortRatioPct: real("short_ratio_pct"), // short/total*100, computed at ingest
    source: text("source").notNull(), // finra-regsho-daily
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("short_volume_daily_symbol_date_source_idx").on(table.symbol, table.date, table.source)],
);

export const insiderTransactions = sqliteTable(
  "insider_transactions",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    accessionNumber: text("accession_number").notNull(),
    symbol: text("symbol").notNull(),
    issuerCik: text("issuer_cik").notNull(),
    issuerName: text("issuer_name"),
    ownerName: text("owner_name").notNull(),
    ownerTitle: text("owner_title"),
    relationship: text("relationship"), // director|officer|tenPercent|other combos
    transactionDate: text("transaction_date").notNull(),
    filedDate: text("filed_date"),
    code: text("code").notNull(), // P purchase, S sale, A grant, M exercise, F tax, G gift...
    acquiredDisposed: text("acquired_disposed"), // A | D
    shares: real("shares"),
    price: real("price"),
    valueUsd: real("value_usd"), // shares*price when both present
    sharesOwnedAfter: real("shares_owned_after"),
    directIndirect: text("direct_indirect"),
    securityTitle: text("security_title"),
    sourceUrl: text("source_url").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  }, (table) => [
    check("insider_transactions_acquired_disposed_check", sql`${table.acquiredDisposed} IS NULL OR ${table.acquiredDisposed} IN ('A', 'D')`),
    check("insider_transactions_direct_indirect_check", sql`${table.directIndirect} IS NULL OR ${table.directIndirect} IN ('D', 'I')`),
  ]);

export const institutionalHoldings = sqliteTable(
  "institutional_holdings",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    managerCik: text("manager_cik").notNull(),
    managerName: text("manager_name").notNull(),
    reportPeriod: text("report_period").notNull(),
    filedDate: text("filed_date"),
    accessionNumber: text("accession_number").notNull(),
    cusip: text("cusip").notNull(),
    issuerName: text("issuer_name").notNull(),
    titleOfClass: text("title_of_class"),
    symbol: text("symbol"), // name-normalized match to universe, nullable + labeled
    shares: real("shares"),
    valueUsd: real("value_usd"),
    putCall: text("put_call"),
    sourceUrl: text("source_url").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
    // P2-2b/P2-2e: confirmed CUSIP identity only. Stays null while
    // the link is a name-match candidate (security_links,
    // method=name_match); cusip-links.ts stamps it when SEC FTD
    // evidence confirms the pair (cusip_exact). The name-matched
    // symbol above is preserved even when it disagrees.
    securityId: integer("security_id").references(() => securities.securityId, { onDelete: "set null" }),
  },
  (table) => [index("institutional_holdings_security_id_idx").on(table.securityId)],
);

export const cotPositions = sqliteTable(
  "cot_positions",
  {
    reportDate: text("report_date").notNull(),
    marketCode: text("market_code").notNull(),
    marketName: text("market_name").notNull(),
    labelKo: text("label_ko").notNull(),
    openInterest: real("open_interest"),
    noncommLong: real("noncomm_long"),
    noncommShort: real("noncomm_short"),
    commLong: real("comm_long"),
    commShort: real("comm_short"),
    managedMoneyLong: real("managed_money_long"), // disaggregated, commodities only
    managedMoneyShort: real("managed_money_short"),
    prodMercLong: real("prod_merc_long"),
    prodMercShort: real("prod_merc_short"),
    source: text("source").notNull(), // cftc-cot-legacy+disagg
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("cot_positions_date_market_source_idx").on(table.reportDate, table.marketCode, table.source)],
);

export const vixTermStructure = sqliteTable(
  "vix_term_structure",
  {
    date: text("date").notNull(),
    tenor: text("tenor").notNull(), // VIX9D|VIX|VIX3M|VIX6M|VIX1Y
    close: real("close").notNull(),
    source: text("source").notNull(), // cboe-index-history
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("vix_term_date_tenor_source_idx").on(table.date, table.tenor, table.source),
    check("vix_term_structure_tenor_check", sql`${table.tenor} IN ('VIX9D', 'VIX', 'VIX3M', 'VIX6M', 'VIX1Y')`),
  ],
);

export const energyInventories = sqliteTable(
  "energy_inventories",
  {
    seriesId: text("series_id").notNull(), // eia-ng-storage-total | region ids
    labelKo: text("label_ko").notNull(),
    date: text("date").notNull(),
    value: real("value").notNull(),
    unit: text("unit").notNull(),
    netChange: real("net_change"),
    fiveYearAvg: real("five_year_avg"),
    pctVsYearAgo: real("pct_vs_year_ago"),
    pctVsFiveYearAvg: real("pct_vs_five_year_avg"),
    source: text("source").notNull(), // eia-wngsr
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("energy_inventories_series_date_source_idx").on(table.seriesId, table.date, table.source)],
);

export const nyfedRates = sqliteTable(
  "nyfed_rates",
  {
    rateType: text("rate_type").notNull(), // SOFR|TGCR|BGCR|EFFR|OBFR
    date: text("date").notNull(),
    percentRate: real("percent_rate").notNull(),
    percentile1: real("percentile1"),
    percentile25: real("percentile25"),
    percentile75: real("percentile75"),
    percentile99: real("percentile99"),
    volumeBillions: real("volume_billions"),
    targetFrom: real("target_from"),
    targetTo: real("target_to"),
    source: text("source").notNull(), // nyfed-markets-api
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("nyfed_rates_type_date_source_idx").on(table.rateType, table.date, table.source),
    check("nyfed_rates_rate_type_check", sql`${table.rateType} IN ('SOFR', 'TGCR', 'BGCR', 'EFFR', 'OBFR')`),
  ],
);

export const somaHoldings = sqliteTable(
  "soma_holdings",
  {
    asOfDate: text("as_of_date").notNull(),
    totalUsd: real("total_usd"),
    billsUsd: real("bills_usd"),
    notesBondsUsd: real("notes_bonds_usd"),
    tipsUsd: real("tips_usd"),
    mbsUsd: real("mbs_usd"),
    agenciesUsd: real("agencies_usd"),
    source: text("source").notNull(), // nyfed-soma-summary
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("soma_holdings_date_source_idx").on(table.asOfDate, table.source)],
);

export const congressPtrFilings = sqliteTable(
  "congress_ptr_filings",
  {
    docId: text("doc_id").primaryKey(),
    chamber: text("chamber").notNull(), // house (senate eFD not machine-readable here)
    memberName: text("member_name").notNull(),
    stateDistrict: text("state_district"),
    filingDate: text("filing_date"),
    filingYear: integer("filing_year"),
    pdfUrl: text("pdf_url").notNull(),
    source: text("source").notNull(), // house-clerk-disclosures
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  }, (table) => [
    check("congress_ptr_filings_chamber_check", sql`${table.chamber} IN ('house', 'senate')`),
  ]);

// --- P2-4 observability & recovery ---
// Client-measured action latency samples (no arguments/payloads),
// deduplicated client error reports, and restore drill records.
// Operational logs only: retention caps in observability.ts prune
// these plus fetch/provider/operation logs; data tables and frozen
// research records are never pruned.
export const actionTelemetry = sqliteTable("action_telemetry", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  action: text("action").notNull(),
  durationMs: integer("duration_ms").notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
  // client = browser-measured felt latency; server = measured inside
  // a server action (operations verification self-sample). The two
  // are never averaged together without naming the source.
  source: text("source").notNull().default("client"),
}, (table) => [
  index("action_telemetry_action_recorded_idx").on(table.action, table.recordedAt),
  index("action_telemetry_recorded_idx").on(table.recordedAt),
  check("action_telemetry_duration_check", sql`${table.durationMs} >= 0`),
  check("action_telemetry_source_check", sql`${table.source} IN ('client', 'server')`),
]);

export const clientErrorReports = sqliteTable("client_error_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fingerprint: text("fingerprint").notNull().unique(),
  kind: text("kind").notNull(), // render | window | unhandledrejection | mount
  message: text("message").notNull(),
  stack: text("stack"),
  screen: text("screen"),
  occurrences: integer("occurrences").notNull().default(1),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("client_error_reports_last_seen_idx").on(table.lastSeenAt),
  check("client_error_reports_kind_check",
    sql`${table.kind} IN ('render', 'window', 'unhandledrejection', 'mount')`),
  check("client_error_reports_occurrences_check", sql`${table.occurrences} >= 1`),
]);

export const restoreDrills = sqliteTable("restore_drills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  backupDate: text("backup_date").notNull(), // YYYY-MM-DD backup exercised
  result: text("result").notNull(), // ok | partial | failed
  note: text("note"),
  recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  check("restore_drills_result_check",
    sql`${table.result} IN ('ok', 'partial', 'failed')`),
]);

// --- Operations verification bundle (2026-12-24) ---
// One row per verification run: the checks evaluated against the
// real stored rows at that moment, with the pass/warn/fail criteria
// stated per check. History is append-only so "verified in the
// sandbox" can never again substitute for an actual-store record.
export const opsVerificationRuns = sqliteTable("ops_verification_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  trigger: text("trigger").notNull(), // manual | post-submit | restore-drill
  status: text("status").notNull(), // pass | warn | fail
  summary: text("summary").notNull(),
  checksJson: text("checks_json").notNull(),
  widened: integer("widened", { mode: "boolean" }).notNull().default(false),
  ranAt: integer("ran_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("ops_verification_runs_ran_idx").on(table.ranAt),
  check("ops_verification_runs_trigger_check",
    sql`${table.trigger} IN ('manual', 'post-submit', 'restore-drill')`),
  check("ops_verification_runs_status_check",
    sql`${table.status} IN ('pass', 'warn', 'fail')`),
]);

// --- Stage 3 forecast/linkage deepening (2026-12-24, migration 0038) ---
// Rotation state distinguishes "checked, no event" from "never
// checked" for insider/consensus coverage. PTR transaction detail is
// parsed from the official House PDF text layer; paper scans with no
// text layer are recorded as no_text, never reconstructed. News tag
// reviews persist manual confirmation/rejection so a rejected auto
// tag cannot resurrect on the next retag.
export const insiderCollectionState = sqliteTable("insider_collection_state", {
  symbol: text("symbol").primaryKey(),
  grade: text("grade"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }).notNull(),
  lastFiledDate: text("last_filed_date"),
  filingsSeen: integer("filings_seen").notNull().default(0),
  rowsStored: integer("rows_stored").notNull().default(0),
  status: text("status").notNull(), // ok | no_cik | failed
  error: text("error"),
}, (table) => [
  index("insider_collection_state_checked_idx").on(table.lastCheckedAt),
  check("insider_collection_state_grade_check",
    sql`${table.grade} IS NULL OR ${table.grade} IN ('core', 'extended', 'watch', 'excluded', 'unclassified')`),
  check("insider_collection_state_status_check",
    sql`${table.status} IN ('ok', 'no_cik', 'failed')`),
  check("insider_collection_state_counts_check",
    sql`${table.filingsSeen} >= 0 AND ${table.rowsStored} >= 0`),
]);

export const consensusCollectionState = sqliteTable("consensus_collection_state", {
  symbol: text("symbol").primaryKey(),
  grade: text("grade"),
  lastRequestedAt: integer("last_requested_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
  status: text("status").notNull(), // requested | seen
}, (table) => [
  index("consensus_collection_state_requested_idx").on(table.lastRequestedAt),
  check("consensus_collection_state_grade_check",
    sql`${table.grade} IS NULL OR ${table.grade} IN ('core', 'extended', 'watch', 'excluded', 'unclassified')`),
  check("consensus_collection_state_status_check",
    sql`${table.status} IN ('requested', 'seen')`),
]);

export const congressPtrTransactions = sqliteTable("congress_ptr_transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  docId: text("doc_id").notNull()
    .references(() => congressPtrFilings.docId, { onDelete: "cascade" }),
  rowIndex: integer("row_index").notNull(),
  ownerCode: text("owner_code"), // SP | JT | DC | null (member)
  assetName: text("asset_name").notNull(),
  ticker: text("ticker"),
  assetType: text("asset_type"),
  transactionType: text("transaction_type").notNull(),
  transactionDate: text("transaction_date"),
  notificationDate: text("notification_date"),
  amountMin: real("amount_min"),
  amountMax: real("amount_max"),
  amountLabel: text("amount_label"),
  filingStatus: text("filing_status"),
  subholdingOf: text("subholding_of"),
  description: text("description"),
  sourceUrl: text("source_url").notNull(),
  parsedAt: integer("parsed_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  uniqueIndex("congress_ptr_transactions_doc_row_idx").on(table.docId, table.rowIndex),
  index("congress_ptr_transactions_ticker_date_idx").on(table.ticker, table.transactionDate),
  index("congress_ptr_transactions_date_idx").on(table.transactionDate),
  check("congress_ptr_transactions_owner_check",
    sql`${table.ownerCode} IS NULL OR ${table.ownerCode} IN ('SP', 'JT', 'DC')`),
  check("congress_ptr_transactions_type_check",
    sql`${table.transactionType} IN ('P', 'S', 'S (partial)', 'E', 'E (partial)')`),
  check("congress_ptr_transactions_amount_check",
    sql`(${table.amountMin} IS NULL OR ${table.amountMin} >= 0) AND (${table.amountMax} IS NULL OR ${table.amountMax} >= 0) AND (${table.amountMin} IS NULL OR ${table.amountMax} IS NULL OR ${table.amountMax} >= ${table.amountMin})`),
]);

export const congressPtrParseState = sqliteTable("congress_ptr_parse_state", {
  docId: text("doc_id").primaryKey()
    .references(() => congressPtrFilings.docId, { onDelete: "cascade" }),
  status: text("status").notNull(), // parsed | no_text | failed
  transactions: integer("transactions").notNull().default(0),
  attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }).notNull(),
  parserVersion: integer("parser_version").notNull(),
  error: text("error"),
}, (table) => [
  index("congress_ptr_parse_state_status_idx").on(table.status, table.attemptedAt),
  check("congress_ptr_parse_state_status_check",
    sql`${table.status} IN ('parsed', 'no_text', 'failed')`),
  check("congress_ptr_parse_state_counts_check",
    sql`${table.transactions} >= 0 AND ${table.parserVersion} >= 1`),
]);

export const newsTickerTagReviews = sqliteTable("news_ticker_tag_reviews", {
  eventId: integer("event_id").notNull()
    .references(() => newsEvents.id, { onDelete: "cascade" }),
  ticker: text("ticker").notNull(),
  decision: text("decision").notNull(), // confirmed | rejected
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  uniqueIndex("news_ticker_tag_reviews_unique_idx").on(table.eventId, table.ticker),
  check("news_ticker_tag_reviews_decision_check",
    sql`${table.decision} IN ('confirmed', 'rejected')`),
]);

// --- Forecast record/evaluation loop (2026-12-25, migration 0041) ---
// The operating prediction ledger, outside the frozen research layer.
// A forecast is fixed at issuance (reference value = latest stored
// value at that moment, probability, horizon, basis) and never edited;
// evaluation later fills the realized value from stored bars or
// observations and scores it (Brier / log loss / hit) against the
// naive base-rate probability frozen at issuance. Misses carry a
// review (failure cause, alternative explanation, lesson) so failure
// memory accumulates as records, not narrative. System forecasts come
// from transparent deterministic rules over stored data; manual ones
// are judgment forecasts recorded before their horizon.
export const forecastRecords = sqliteTable("forecast_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  origin: text("origin").notNull(), // system | manual
  ruleId: text("rule_id"), // system rule id, null for manual
  targetKind: text("target_kind").notNull(), // symbol | series
  targetKey: text("target_key").notNull(), // SPY | fred:DGS10
  targetLabel: text("target_label").notNull(),
  unit: text("unit").notNull(),
  issuedAt: integer("issued_at", { mode: "timestamp_ms" }).notNull(),
  referenceDate: text("reference_date").notNull(), // date of reference value
  referenceValue: real("reference_value").notNull(),
  horizonDays: integer("horizon_days").notNull(),
  horizonDate: text("horizon_date").notNull(),
  probabilityUp: real("probability_up").notNull(), // P(value at horizon > reference)
  naiveProbabilityUp: real("naive_probability_up").notNull(), // base rate at issuance
  // Bayesian uncertainty frozen at issuance (migration 0042).
  // Null on records issued before the layer existed — never
  // backfilled, because the interval must be what was knowable
  // at issuance, not recomputed with later data.
  naiveCiLow: real("naive_ci_low"), // base-rate posterior 90% CI
  naiveCiHigh: real("naive_ci_high"),
  predQ10: real("pred_q10"), // posterior predictive quantiles of
  predQ50: real("pred_q50"), // the horizon value (80% interval)
  predQ90: real("pred_q90"),
  predProbUp: real("pred_prob_up"), // predictive P(up), unconditional
  predWindows: integer("pred_windows"), // non-overlapping windows used
  intervalHit: integer("interval_hit", { mode: "boolean" }), // actual in [q10,q90]
  intervalScore: real("interval_score"), // Winkler score, alpha=0.2
  predictedValue: real("predicted_value"), // optional point forecast
  basis: text("basis").notNull(),
  invalidation: text("invalidation"),
  status: text("status").notNull().default("open"), // open | evaluated
  actualDate: text("actual_date"),
  actualValue: real("actual_value"),
  outcomeUp: integer("outcome_up", { mode: "boolean" }),
  hit: integer("hit", { mode: "boolean" }),
  brier: real("brier"),
  naiveBrier: real("naive_brier"),
  logLoss: real("log_loss"),
  pointError: real("point_error"), // actual - predicted, when point given
  evaluatedAt: integer("evaluated_at", { mode: "timestamp_ms" }),
  reviewStatus: text("review_status"), // pending | reviewed (evaluated only)
  failureCause: text("failure_cause"),
  alternativeExplanation: text("alternative_explanation"),
  lesson: text("lesson"),
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
}, (table) => [
  uniqueIndex("forecast_records_system_unique_idx")
    .on(table.ruleId, table.targetKey, table.referenceDate),
  index("forecast_records_status_horizon_idx").on(table.status, table.horizonDate),
  index("forecast_records_issued_idx").on(table.issuedAt),
  check("forecast_records_origin_check", sql`${table.origin} IN ('system', 'manual')`),
  check("forecast_records_target_kind_check", sql`${table.targetKind} IN ('symbol', 'series')`),
  check("forecast_records_status_check", sql`${table.status} IN ('open', 'evaluated')`),
  check("forecast_records_probability_check",
    sql`${table.probabilityUp} > 0 AND ${table.probabilityUp} < 1 AND ${table.naiveProbabilityUp} > 0 AND ${table.naiveProbabilityUp} < 1`),
  check("forecast_records_horizon_check",
    sql`${table.horizonDays} >= 1 AND ${table.horizonDate} > ${table.referenceDate}`),
  check("forecast_records_review_check",
    sql`${table.reviewStatus} IS NULL OR ${table.reviewStatus} IN ('pending', 'reviewed')`),
]);

// Single-row loop heartbeat: when the loop last ran and what it did,
// so "running" is a stored fact, not a claim.
export const forecastLoopState = sqliteTable("forecast_loop_state", {
  id: integer("id").primaryKey(),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
  lastGenerated: integer("last_generated").notNull().default(0),
  lastEvaluated: integer("last_evaluated").notNull().default(0),
  lastNote: text("last_note"),
  totalRuns: integer("total_runs").notNull().default(0),
});
