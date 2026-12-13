CREATE TABLE companies (
  ticker TEXT PRIMARY KEY NOT NULL,
  cik TEXT NOT NULL,
  name TEXT,
  exchanges TEXT,
  sic_description TEXT,
  last_fetched_at INTEGER
);
--> statement-breakpoint
CREATE TABLE filings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL,
  cik TEXT NOT NULL,
  accession_number TEXT NOT NULL,
  form TEXT NOT NULL,
  filing_date TEXT NOT NULL,
  report_date TEXT,
  acceptance_datetime TEXT,
  primary_document TEXT,
  primary_doc_description TEXT,
  items TEXT,
  document_url TEXT,
  index_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX filings_ticker_accession_idx ON filings (ticker, accession_number);
--> statement-breakpoint
CREATE TABLE fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  http_status INTEGER,
  ok INTEGER NOT NULL,
  filing_count INTEGER,
  duration_ms INTEGER NOT NULL,
  error TEXT,
  called_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
