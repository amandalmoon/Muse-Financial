// Drizzle schema for the Financial Intelligence Space.
//
// SEC tables (companies/filings/fetch_logs/settings) predate the full
// service build and are preserved as-is. The tables below add: indicator
// series + observations (BLS/FRED/Treasury), policy events (Federal
// Register, Federal Reserve RSS, FOMC calendar), market quote snapshots,
// the verified news store (events/sources/claims/updates), per-provider
// connection status + call logs, and per-article user state.

import { integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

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
});

export const indicatorObservations = sqliteTable(
  "indicator_observations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    seriesPk: text("series_pk").notNull(),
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
  (table) => [uniqueIndex("policy_provider_external_idx").on(table.provider, table.externalId)],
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
});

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
  (table) => [uniqueIndex("news_event_key_idx").on(table.eventKey)],
);

export const newsSources = sqliteTable(
  "news_sources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    eventId: integer("event_id").notNull(),
    sourceName: text("source_name").notNull(),
    title: text("title"),
    url: text("url").notNull(),
    publishedAt: text("published_at"),
    sourceType: text("source_type").notNull(), // official | media | specialist
    verificationLevel: text("verification_level").notNull(),
  },
  (table) => [uniqueIndex("news_source_event_url_idx").on(table.eventId, table.url)],
);

export const newsClaims = sqliteTable("news_claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: integer("event_id").notNull(),
  claim: text("claim").notNull(),
  verificationLevel: text("verification_level").notNull(),
  sourceName: text("source_name"),
  sourceUrl: text("source_url"),
});

// Change history: every time an existing event gains a new fact or a
// correction, a row lands here instead of silently overwriting the past.
export const newsUpdates = sqliteTable("news_updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: integer("event_id").notNull(),
  note: text("note").notNull(),
  changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
});

export const userState = sqliteTable("user_state", {
  eventId: integer("event_id").primaryKey(),
  read: integer("read", { mode: "boolean" }).notNull().default(false),
  bookmarked: integer("bookmarked", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const watchlist = sqliteTable("watchlist", {
  ticker: text("ticker").primaryKey(),
  addedAt: integer("added_at", { mode: "timestamp_ms" }).notNull(),
});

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
});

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
});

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
});

// ALFRED vintage history: every value a period has ever carried, with
// the realtime window in which it was the known value. realtimeEnd
// 9999-12-31 = still current. First release = min realtimeStart.
export const indicatorVintages = sqliteTable(
  "indicator_vintages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    seriesPk: text("series_pk").notNull(),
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
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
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
});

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

// Daily OHLCV from the Nasdaq official API (full listed history where the
// vendor provides it). Close is the vendor's published close; dividend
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
    source: text("source").notNull(), // nasdaq
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("price_history_symbol_date_idx").on(table.symbol, table.date)],
);

// SEC XBRL Company Facts: one row per reported fact. The same period can
// appear multiple times (original filing + amendments/restatements);
// filed/accession distinguish them, so revisions are preserved, not merged.
// periodStart is part of the fact identity: one filing reports the annual,
// year-to-date and individual-quarter facts for the same period end, and
// omitting the start date from the unique key made them overwrite each
// other (the V1.2 root cause). periodStartKey is the non-null form used
// by the unique index (SQLite treats NULLs as distinct).
export const companyFinancials = sqliteTable(
  "company_financials",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ticker: text("ticker").notNull(),
    concept: text("concept").notNull(), // XBRL concept name
    taxonomy: text("taxonomy"), // us-gaap | dei
    conceptLabel: text("concept_label"), // taxonomy label from Company Facts
    labelKo: text("label_ko").notNull(),
    unit: text("unit").notNull(), // USD | shares | USD/shares
    periodEnd: text("period_end").notNull(),
    periodStart: text("period_start"),
    periodStartKey: text("period_start_key").notNull().default(""),
    fiscalYear: integer("fiscal_year"),
    fiscalPeriod: text("fiscal_period"), // FY | Q1..Q4
    form: text("form"),
    filed: text("filed").notNull(),
    value: real("value").notNull(),
    accession: text("accession").notNull(),
    frame: text("frame"),
    sourceUrl: text("source_url"), // EDGAR filing index for the accession
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("company_financials_dedupe_idx").on(
      table.ticker,
      table.concept,
      table.unit,
      table.periodStartKey,
      table.periodEnd,
      table.filed,
      table.accession,
    ),
  ],
);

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
});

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
});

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
});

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
});

export const researchForecasts = sqliteTable("research_forecasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  hypothesisId: text("hypothesis_id"),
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
});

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
});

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
});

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
});

export const benchmarkRuns = sqliteTable(
  "benchmark_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runLabel: text("run_label").notNull(),
    problemId: text("problem_id").notNull(),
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
    experimentId: text("experiment_id"),
    agentRunId: text("agent_run_id"),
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
  ],
);

// Improvement candidates derived from classified pilot failures. A
// candidate is only a proposal until it is tried on dev problems and
// then evaluated on previously unused eval problems; non-improving
// changes stay recorded with their failure analysis.
export const researchImprovementCandidates = sqliteTable("research_improvement_candidates", {
  id: text("id").primaryKey(),
  experimentId: text("experiment_id"),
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
});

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
  parentRunId: text("parent_run_id"),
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
});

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
});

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
});

export const empiricalCells = sqliteTable(
  "empirical_cells",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    experimentId: text("experiment_id").notNull(),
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
  ],
);

export const empiricalReports = sqliteTable("empirical_reports", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  payloadJson: text("payload_json").notNull(),
  dataFingerprint: text("data_fingerprint").notNull(),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
});
