CREATE TABLE price_history (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  open REAL,
  high REAL,
  low REAL,
  close REAL NOT NULL,
  volume REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX price_history_symbol_date_idx ON price_history (symbol, date);
--> statement-breakpoint
CREATE TABLE company_financials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL,
  concept TEXT NOT NULL,
  label_ko TEXT NOT NULL,
  unit TEXT NOT NULL,
  period_end TEXT NOT NULL,
  period_start TEXT,
  fiscal_year INTEGER,
  fiscal_period TEXT,
  form TEXT,
  filed TEXT NOT NULL,
  value REAL NOT NULL,
  accession TEXT NOT NULL,
  frame TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX company_financials_dedupe_idx ON company_financials (ticker, concept, unit, period_end, filed, accession);
--> statement-breakpoint
CREATE TABLE historical_events (
  id TEXT PRIMARY KEY,
  event_date TEXT NOT NULL,
  first_public_date TEXT,
  category TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  institution TEXT,
  description_ko TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_name TEXT,
  verification TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE backfill_jobs (
  job_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  checkpoint TEXT,
  detail_json TEXT,
  counts_json TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  error TEXT
);
--> statement-breakpoint
CREATE TABLE coverage_audit (
  series_pk TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  definition_ko TEXT,
  unit TEXT,
  frequency TEXT,
  source_first TEXT,
  source_last TEXT,
  source_count INTEGER,
  stored_first TEXT,
  stored_last TEXT,
  stored_count INTEGER NOT NULL,
  coverage_pct REAL,
  missing_json TEXT,
  duplicate_count INTEGER NOT NULL,
  revision_preserved INTEGER NOT NULL,
  limitation TEXT,
  cause TEXT,
  can_backfill INTEGER NOT NULL,
  audited_at INTEGER NOT NULL
);
