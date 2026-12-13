CREATE TABLE indicator_series (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  series_id TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  unit TEXT NOT NULL,
  frequency TEXT NOT NULL,
  seasonal TEXT NOT NULL,
  category TEXT NOT NULL,
  source_url TEXT NOT NULL,
  updated_at INTEGER
);
--> statement-breakpoint
CREATE TABLE indicator_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_pk TEXT NOT NULL,
  period_date TEXT NOT NULL,
  period_label TEXT NOT NULL,
  value REAL NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX obs_series_period_idx ON indicator_observations (series_pk, period_date);
--> statement-breakpoint
CREATE TABLE provider_status (
  provider TEXT PRIMARY KEY NOT NULL,
  last_attempt_at INTEGER,
  last_success_at INTEGER,
  last_http_status INTEGER,
  last_error TEXT,
  item_count INTEGER
);
--> statement-breakpoint
CREATE TABLE provider_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  http_status INTEGER,
  ok INTEGER NOT NULL,
  item_count INTEGER,
  duration_ms INTEGER NOT NULL,
  error TEXT,
  called_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE policy_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  agency TEXT,
  published_at TEXT,
  effective_date TEXT,
  comment_close_date TEXT,
  url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX policy_provider_external_idx ON policy_events (provider, external_id);
--> statement-breakpoint
CREATE TABLE quotes (
  symbol TEXT PRIMARY KEY NOT NULL,
  label_ko TEXT NOT NULL,
  group_name TEXT NOT NULL,
  name TEXT,
  price REAL,
  change REAL,
  change_percent REAL,
  currency TEXT,
  market_status TEXT,
  as_of TEXT,
  history_json TEXT,
  fetched_at INTEGER,
  last_error TEXT
);
--> statement-breakpoint
CREATE TABLE news_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL,
  category TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  summary_ko TEXT NOT NULL,
  what_changed TEXT,
  why_it_matters TEXT,
  market_reaction TEXT,
  watch_next TEXT,
  event_time TEXT,
  importance INTEGER NOT NULL DEFAULT 3,
  verification_level TEXT NOT NULL,
  related_series TEXT,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX news_event_key_idx ON news_events (event_key);
--> statement-breakpoint
CREATE TABLE news_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  source_name TEXT NOT NULL,
  title TEXT,
  url TEXT NOT NULL,
  published_at TEXT,
  source_type TEXT NOT NULL,
  verification_level TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX news_source_event_url_idx ON news_sources (event_id, url);
--> statement-breakpoint
CREATE TABLE news_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  claim TEXT NOT NULL,
  verification_level TEXT NOT NULL,
  source_name TEXT,
  source_url TEXT
);
--> statement-breakpoint
CREATE TABLE news_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE user_state (
  event_id INTEGER PRIMARY KEY NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  bookmarked INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE watchlist (
  ticker TEXT PRIMARY KEY NOT NULL,
  added_at INTEGER NOT NULL
);
