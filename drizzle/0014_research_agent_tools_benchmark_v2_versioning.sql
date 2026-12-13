CREATE TABLE research_agent_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL,
  parent_run_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  as_of TEXT,
  trace_json TEXT NOT NULL,
  memory_hits_json TEXT,
  draft_answer TEXT,
  draft_numeric REAL,
  final_answer TEXT,
  final_numeric REAL,
  numeric_unit TEXT,
  verification_json TEXT,
  hypotheses_json TEXT,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  data_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  change_note TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN protocol TEXT NOT NULL DEFAULT 'legacy';
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN draft_numeric_answer REAL;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN draft_correct INTEGER;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN tool_calls INTEGER;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN duration_ms INTEGER;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN prompt_hash TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN conditions_json TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_problems ADD COLUMN generator_json TEXT;
