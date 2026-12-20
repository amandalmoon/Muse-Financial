CREATE TABLE universe_members (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sector TEXT,
  sub_industry TEXT,
  cik TEXT,
  date_added TEXT,
  market_cap REAL,
  active INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  price_first_date TEXT,
  price_last_date TEXT,
  price_rows INTEGER NOT NULL DEFAULT 0,
  price_backfilled_at INTEGER,
  price_fetched_at INTEGER,
  price_error TEXT
);
