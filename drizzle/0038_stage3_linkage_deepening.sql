CREATE TABLE insider_collection_state (
  symbol TEXT PRIMARY KEY,
  grade TEXT,
  last_checked_at INTEGER NOT NULL,
  last_filed_date TEXT,
  filings_seen INTEGER NOT NULL DEFAULT 0,
  rows_stored INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  CONSTRAINT insider_collection_state_grade_check CHECK (grade IS NULL OR grade IN ('core', 'extended', 'watch', 'excluded', 'unclassified')),
  CONSTRAINT insider_collection_state_status_check CHECK (status IN ('ok', 'no_cik', 'failed')),
  CONSTRAINT insider_collection_state_counts_check CHECK (filings_seen >= 0 AND rows_stored >= 0)
);
--> statement-breakpoint
CREATE INDEX insider_collection_state_checked_idx ON insider_collection_state (last_checked_at);
--> statement-breakpoint
CREATE TABLE consensus_collection_state (
  symbol TEXT PRIMARY KEY,
  grade TEXT,
  last_requested_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  status TEXT NOT NULL,
  CONSTRAINT consensus_collection_state_grade_check CHECK (grade IS NULL OR grade IN ('core', 'extended', 'watch', 'excluded', 'unclassified')),
  CONSTRAINT consensus_collection_state_status_check CHECK (status IN ('requested', 'seen'))
);
--> statement-breakpoint
CREATE INDEX consensus_collection_state_requested_idx ON consensus_collection_state (last_requested_at);
--> statement-breakpoint
CREATE TABLE congress_ptr_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL REFERENCES congress_ptr_filings(doc_id) ON DELETE CASCADE,
  row_index INTEGER NOT NULL,
  owner_code TEXT,
  asset_name TEXT NOT NULL,
  ticker TEXT,
  asset_type TEXT,
  transaction_type TEXT NOT NULL,
  transaction_date TEXT,
  notification_date TEXT,
  amount_min REAL,
  amount_max REAL,
  amount_label TEXT,
  filing_status TEXT,
  subholding_of TEXT,
  description TEXT,
  source_url TEXT NOT NULL,
  parsed_at INTEGER NOT NULL,
  CONSTRAINT congress_ptr_transactions_owner_check CHECK (owner_code IS NULL OR owner_code IN ('SP', 'JT', 'DC')),
  CONSTRAINT congress_ptr_transactions_type_check CHECK (transaction_type IN ('P', 'S', 'S (partial)', 'E', 'E (partial)')),
  CONSTRAINT congress_ptr_transactions_amount_check CHECK ((amount_min IS NULL OR amount_min >= 0) AND (amount_max IS NULL OR amount_max >= 0) AND (amount_min IS NULL OR amount_max IS NULL OR amount_max >= amount_min))
);
--> statement-breakpoint
CREATE UNIQUE INDEX congress_ptr_transactions_doc_row_idx ON congress_ptr_transactions (doc_id, row_index);
--> statement-breakpoint
CREATE INDEX congress_ptr_transactions_ticker_date_idx ON congress_ptr_transactions (ticker, transaction_date);
--> statement-breakpoint
CREATE INDEX congress_ptr_transactions_date_idx ON congress_ptr_transactions (transaction_date);
--> statement-breakpoint
CREATE TABLE congress_ptr_parse_state (
  doc_id TEXT PRIMARY KEY REFERENCES congress_ptr_filings(doc_id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  transactions INTEGER NOT NULL DEFAULT 0,
  attempted_at INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  error TEXT,
  CONSTRAINT congress_ptr_parse_state_status_check CHECK (status IN ('parsed', 'no_text', 'failed')),
  CONSTRAINT congress_ptr_parse_state_counts_check CHECK (transactions >= 0 AND parser_version >= 1)
);
--> statement-breakpoint
CREATE INDEX congress_ptr_parse_state_status_idx ON congress_ptr_parse_state (status, attempted_at);
--> statement-breakpoint
CREATE TABLE news_ticker_tag_reviews (
  event_id INTEGER NOT NULL REFERENCES news_events(id) ON DELETE CASCADE,
  ticker TEXT NOT NULL,
  decision TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  CONSTRAINT news_ticker_tag_reviews_decision_check CHECK (decision IN ('confirmed', 'rejected'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX news_ticker_tag_reviews_unique_idx ON news_ticker_tag_reviews (event_id, ticker);
