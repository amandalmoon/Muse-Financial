CREATE TABLE adjusted_prices (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  close REAL,
  adj_close REAL NOT NULL,
  dividend REAL,
  split_factor REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX adjusted_prices_symbol_date_source_idx ON adjusted_prices(symbol, date, source);
--> statement-breakpoint
CREATE INDEX adjusted_prices_symbol_date_idx ON adjusted_prices(symbol, date);
--> statement-breakpoint
CREATE TABLE corporate_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  event_date TEXT NOT NULL,
  action_type TEXT NOT NULL,
  amount REAL,
  ratio REAL,
  source TEXT NOT NULL,
  source_url TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX corporate_actions_unique_idx ON corporate_actions(symbol, event_date, action_type, source);
--> statement-breakpoint
CREATE TABLE sec_filing_stream (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  accession_number TEXT NOT NULL,
  cik TEXT NOT NULL,
  ticker TEXT,
  company_name TEXT,
  form TEXT NOT NULL,
  filed_at TEXT,
  acceptance_datetime TEXT,
  title TEXT,
  items TEXT,
  index_url TEXT NOT NULL,
  document_url TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX sec_filing_stream_unique_idx ON sec_filing_stream(accession_number, cik, form);
--> statement-breakpoint
CREATE INDEX sec_filing_stream_filed_idx ON sec_filing_stream(filed_at);
--> statement-breakpoint
CREATE INDEX sec_filing_stream_ticker_idx ON sec_filing_stream(ticker, filed_at);
--> statement-breakpoint
CREATE TABLE quarantine_reviews (
  item_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  metric TEXT NOT NULL,
  metric_label_ko TEXT NOT NULL,
  value REAL,
  gate_status TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  source_surface TEXT NOT NULL,
  as_of TEXT,
  review_state TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  reviewed_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX quarantine_reviews_state_idx ON quarantine_reviews(review_state, gate_status);
--> statement-breakpoint
CREATE TABLE portfolio_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  symbol TEXT,
  kind TEXT NOT NULL,
  quantity REAL,
  price REAL,
  amount_usd REAL NOT NULL,
  fee_usd REAL NOT NULL DEFAULT 0,
  fx_rate REAL,
  note TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX portfolio_transactions_date_idx ON portfolio_transactions(trade_date, id);
--> statement-breakpoint
CREATE TABLE news_ticker_tags (
  event_id INTEGER NOT NULL,
  ticker TEXT NOT NULL,
  source TEXT NOT NULL,
  confidence REAL,
  evidence TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX news_ticker_tags_unique_idx ON news_ticker_tags(event_id, ticker);
--> statement-breakpoint
CREATE INDEX news_ticker_tags_ticker_idx ON news_ticker_tags(ticker, event_id);
--> statement-breakpoint
CREATE TABLE chart_annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  price REAL,
  label TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX chart_annotations_symbol_idx ON chart_annotations(symbol, date);
--> statement-breakpoint
CREATE TABLE treasury_auctions (
  cusip TEXT NOT NULL,
  auction_date TEXT NOT NULL,
  security_type TEXT,
  security_term TEXT,
  issue_date TEXT,
  maturity_date TEXT,
  offering_amount REAL,
  high_yield REAL,
  high_discount_rate REAL,
  bid_to_cover REAL,
  total_accepted REAL,
  indirect_accepted REAL,
  direct_accepted REAL,
  dealer_accepted REAL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX treasury_auctions_unique_idx ON treasury_auctions(cusip, auction_date);
--> statement-breakpoint
CREATE TABLE consensus_snapshots (
  symbol TEXT NOT NULL,
  period TEXT NOT NULL,
  report_date TEXT,
  eps_estimate REAL,
  revenue_estimate REAL,
  eps_actual REAL,
  revenue_actual REAL,
  source TEXT NOT NULL,
  as_of INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX consensus_snapshots_unique_idx ON consensus_snapshots(symbol, period, source);
--> statement-breakpoint
CREATE TABLE option_chain_snapshots (
  symbol TEXT NOT NULL,
  expiry TEXT NOT NULL,
  underlying_price REAL,
  payload_json TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX option_chain_snapshots_unique_idx ON option_chain_snapshots(symbol, expiry, source);
