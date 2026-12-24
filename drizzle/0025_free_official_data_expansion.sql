CREATE TABLE short_interest (
  symbol TEXT NOT NULL,
  settlement_date TEXT NOT NULL,
  issue_name TEXT,
  exchange_code TEXT,
  market_class TEXT,
  current_short REAL NOT NULL,
  previous_short REAL,
  avg_daily_volume REAL,
  days_to_cover REAL,
  change_pct REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX short_interest_symbol_date_idx ON short_interest (symbol, settlement_date);
--> statement-breakpoint
CREATE TABLE short_volume_daily (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  short_volume REAL NOT NULL,
  short_exempt_volume REAL,
  total_volume REAL NOT NULL,
  short_ratio_pct REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX short_volume_daily_symbol_date_idx ON short_volume_daily (symbol, date);
--> statement-breakpoint
CREATE TABLE insider_transactions (
  dedupe_key TEXT PRIMARY KEY,
  accession_number TEXT NOT NULL,
  symbol TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  issuer_name TEXT,
  owner_name TEXT NOT NULL,
  owner_title TEXT,
  relationship TEXT,
  transaction_date TEXT NOT NULL,
  filed_date TEXT,
  code TEXT NOT NULL,
  acquired_disposed TEXT,
  shares REAL,
  price REAL,
  value_usd REAL,
  shares_owned_after REAL,
  direct_indirect TEXT,
  security_title TEXT,
  source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX insider_transactions_symbol_date_idx ON insider_transactions (symbol, transaction_date);
--> statement-breakpoint
CREATE TABLE institutional_holdings (
  dedupe_key TEXT PRIMARY KEY,
  manager_cik TEXT NOT NULL,
  manager_name TEXT NOT NULL,
  report_period TEXT NOT NULL,
  filed_date TEXT,
  accession_number TEXT NOT NULL,
  cusip TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  title_of_class TEXT,
  symbol TEXT,
  shares REAL,
  value_usd REAL,
  put_call TEXT,
  source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX institutional_holdings_symbol_idx ON institutional_holdings (symbol, report_period);
--> statement-breakpoint
CREATE INDEX institutional_holdings_manager_idx ON institutional_holdings (manager_cik, report_period);
--> statement-breakpoint
CREATE TABLE cot_positions (
  report_date TEXT NOT NULL,
  market_code TEXT NOT NULL,
  market_name TEXT NOT NULL,
  label_ko TEXT NOT NULL,
  open_interest REAL,
  noncomm_long REAL,
  noncomm_short REAL,
  comm_long REAL,
  comm_short REAL,
  managed_money_long REAL,
  managed_money_short REAL,
  prod_merc_long REAL,
  prod_merc_short REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX cot_positions_date_market_idx ON cot_positions (report_date, market_code);
--> statement-breakpoint
CREATE TABLE vix_term_structure (
  date TEXT NOT NULL,
  tenor TEXT NOT NULL,
  close REAL NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX vix_term_date_tenor_idx ON vix_term_structure (date, tenor);
--> statement-breakpoint
CREATE TABLE energy_inventories (
  series_id TEXT NOT NULL,
  label_ko TEXT NOT NULL,
  date TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  net_change REAL,
  five_year_avg REAL,
  pct_vs_year_ago REAL,
  pct_vs_five_year_avg REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX energy_inventories_series_date_idx ON energy_inventories (series_id, date);
--> statement-breakpoint
CREATE TABLE nyfed_rates (
  rate_type TEXT NOT NULL,
  date TEXT NOT NULL,
  percent_rate REAL NOT NULL,
  percentile1 REAL,
  percentile25 REAL,
  percentile75 REAL,
  percentile99 REAL,
  volume_billions REAL,
  target_from REAL,
  target_to REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX nyfed_rates_type_date_idx ON nyfed_rates (rate_type, date);
--> statement-breakpoint
CREATE TABLE soma_holdings (
  as_of_date TEXT PRIMARY KEY,
  total_usd REAL,
  bills_usd REAL,
  notes_bonds_usd REAL,
  tips_usd REAL,
  mbs_usd REAL,
  agencies_usd REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE congress_ptr_filings (
  doc_id TEXT PRIMARY KEY,
  chamber TEXT NOT NULL,
  member_name TEXT NOT NULL,
  state_district TEXT,
  filing_date TEXT,
  filing_year INTEGER,
  pdf_url TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
