CREATE TABLE forecast_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin TEXT NOT NULL CHECK (origin IN ('system', 'manual')),
  rule_id TEXT,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('symbol', 'series')),
  target_key TEXT NOT NULL,
  target_label TEXT NOT NULL,
  unit TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  reference_date TEXT NOT NULL,
  reference_value REAL NOT NULL,
  horizon_days INTEGER NOT NULL CHECK (horizon_days >= 1),
  horizon_date TEXT NOT NULL CHECK (horizon_date > reference_date),
  probability_up REAL NOT NULL CHECK (probability_up > 0 AND probability_up < 1),
  naive_probability_up REAL NOT NULL CHECK (naive_probability_up > 0 AND naive_probability_up < 1),
  predicted_value REAL,
  basis TEXT NOT NULL,
  invalidation TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'evaluated')),
  actual_date TEXT,
  actual_value REAL,
  outcome_up INTEGER,
  hit INTEGER,
  brier REAL,
  naive_brier REAL,
  log_loss REAL,
  point_error REAL,
  evaluated_at INTEGER,
  review_status TEXT CHECK (review_status IS NULL OR review_status IN ('pending', 'reviewed')),
  failure_cause TEXT,
  alternative_explanation TEXT,
  lesson TEXT,
  reviewed_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX forecast_records_system_unique_idx
  ON forecast_records (rule_id, target_key, reference_date);
--> statement-breakpoint
CREATE INDEX forecast_records_status_horizon_idx
  ON forecast_records (status, horizon_date);
--> statement-breakpoint
CREATE INDEX forecast_records_issued_idx
  ON forecast_records (issued_at);
--> statement-breakpoint
CREATE TABLE forecast_loop_state (
  id INTEGER PRIMARY KEY,
  last_run_at INTEGER,
  last_generated INTEGER NOT NULL DEFAULT 0,
  last_evaluated INTEGER NOT NULL DEFAULT 0,
  last_note TEXT,
  total_runs INTEGER NOT NULL DEFAULT 0
);
