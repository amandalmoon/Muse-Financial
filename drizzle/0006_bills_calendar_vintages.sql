CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  congress INTEGER NOT NULL,
  type TEXT NOT NULL,
  number TEXT NOT NULL,
  title TEXT NOT NULL,
  introduced_date TEXT,
  origin_chamber TEXT,
  sponsor_name TEXT,
  sponsor_party TEXT,
  sponsor_state TEXT,
  committees_json TEXT,
  policy_area TEXT,
  cosponsors_count INTEGER,
  latest_action_date TEXT,
  latest_action_text TEXT,
  stage TEXT NOT NULL,
  actions_json TEXT,
  laws_json TEXT,
  url TEXT NOT NULL,
  update_date TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE calendar_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  title_en TEXT,
  event_date TEXT NOT NULL,
  event_time_et TEXT,
  starts_at_utc TEXT,
  reference_period TEXT,
  confirmed INTEGER NOT NULL DEFAULT 1,
  source_url TEXT NOT NULL,
  related_series TEXT,
  consensus_value REAL,
  consensus_note TEXT,
  previous_date TEXT,
  change_note TEXT,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE indicator_vintages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_pk TEXT NOT NULL,
  period_date TEXT NOT NULL,
  value REAL NOT NULL,
  realtime_start TEXT NOT NULL,
  realtime_end TEXT,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX vintage_series_period_start_idx ON indicator_vintages (series_pk, period_date, realtime_start);
--> statement-breakpoint
DELETE FROM settings WHERE key = 'apikey_congress';
