CREATE TABLE institute_runs (
  id TEXT PRIMARY KEY,
  as_of TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  data_fingerprint TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_hypotheses (
  id TEXT PRIMARY KEY,
  study TEXT NOT NULL,
  question TEXT NOT NULL,
  prior_research TEXT NOT NULL,
  mechanism TEXT NOT NULL,
  required_data TEXT NOT NULL,
  method TEXT NOT NULL,
  competing TEXT NOT NULL,
  result TEXT,
  counter_evidence TEXT,
  failure_cause TEXT,
  uncertainty TEXT,
  status TEXT NOT NULL DEFAULT 'testing',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_forecasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hypothesis_id TEXT,
  target_label TEXT NOT NULL,
  target_series TEXT,
  horizon_date TEXT NOT NULL,
  predicted_value REAL NOT NULL,
  unit TEXT NOT NULL,
  basis TEXT NOT NULL,
  vintage_note TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  actual_value REAL,
  actual_date TEXT,
  evaluated_at INTEGER,
  error REAL,
  abs_error REAL
);
