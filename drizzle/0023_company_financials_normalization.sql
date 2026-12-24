CREATE TABLE IF NOT EXISTS concept_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taxonomy TEXT,
  concept TEXT NOT NULL,
  concept_label TEXT,
  label_ko TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS concept_dict_key_idx
  ON concept_dict (COALESCE(taxonomy, ''), concept, COALESCE(concept_label, ''), label_ko);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS filing_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  accession TEXT NOT NULL,
  form TEXT,
  filed TEXT NOT NULL,
  source_url TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS filing_dict_key_idx
  ON filing_dict (accession, COALESCE(form, ''), filed, COALESCE(source_url, ''));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS unit_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unit TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS unit_dict_key_idx ON unit_dict (unit);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS company_financials_v2 (
  id INTEGER PRIMARY KEY,
  ticker TEXT NOT NULL,
  concept_id INTEGER NOT NULL,
  unit_id INTEGER NOT NULL,
  period_end TEXT NOT NULL,
  period_start TEXT,
  period_start_key TEXT NOT NULL DEFAULT '',
  fiscal_year INTEGER,
  fiscal_period TEXT,
  filing_id INTEGER NOT NULL,
  value REAL NOT NULL,
  frame TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS company_financials_v2_dedupe_idx
  ON company_financials_v2 (ticker, concept_id, unit_id, period_start_key, period_end, filing_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS financials_normalization_state (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'not_started',
  phase TEXT NOT NULL DEFAULT 'copy',
  cursor_ticker TEXT,
  tickers_total INTEGER NOT NULL DEFAULT 0,
  tickers_done INTEGER NOT NULL DEFAULT 0,
  rows_copied INTEGER NOT NULL DEFAULT 0,
  chunk_failures INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  detail_json TEXT,
  error TEXT,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE VIEW company_financials_compat AS
SELECT id, ticker, concept, taxonomy, concept_label, label_ko, unit,
  period_end, period_start, period_start_key, fiscal_year, fiscal_period,
  form, filed, value, accession, frame, source_url, fetched_at
FROM company_financials;
