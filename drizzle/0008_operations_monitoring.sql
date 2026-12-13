CREATE TABLE operation_job_state (
  job_key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_paused INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER,
  last_checked_at INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE operation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  summary TEXT,
  inserted INTEGER,
  updated INTEGER,
  excluded INTEGER,
  api_calls INTEGER,
  agent_tasks INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  detail_json TEXT
);
--> statement-breakpoint
CREATE TABLE weekly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  narrative TEXT,
  generated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
