CREATE TABLE empirical_experiments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  run_label TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  as_of TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  expected_cells INTEGER NOT NULL,
  completed_cells INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
--> statement-breakpoint
CREATE TABLE empirical_cells (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id TEXT NOT NULL,
  problem_id TEXT NOT NULL,
  condition TEXT NOT NULL,
  answer TEXT NOT NULL,
  draft_answer TEXT,
  numeric_answer REAL,
  answer_unit TEXT,
  expected_value REAL,
  correct INTEGER NOT NULL,
  score REAL NOT NULL,
  failure_class TEXT,
  failure_detail TEXT,
  evidence_json TEXT,
  memory_hits_json TEXT,
  model_calls INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  prompt_hash TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX empirical_cells_unique_idx ON empirical_cells (experiment_id, problem_id, condition);
--> statement-breakpoint
CREATE TABLE empirical_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cell_ref TEXT NOT NULL,
  review_kind TEXT NOT NULL,
  verdict TEXT NOT NULL,
  score REAL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX empirical_reviews_unique_idx ON empirical_reviews (cell_ref, review_kind);
--> statement-breakpoint
CREATE TABLE empirical_reports (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  data_fingerprint TEXT NOT NULL,
  generated_at INTEGER NOT NULL
);
