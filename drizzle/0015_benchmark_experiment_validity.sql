CREATE TABLE benchmark_experiments (
  id TEXT PRIMARY KEY,
  run_label TEXT NOT NULL UNIQUE,
  protocol TEXT NOT NULL,
  status TEXT NOT NULL,
  as_of TEXT NOT NULL,
  problem_ids_json TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  expected_cells INTEGER NOT NULL,
  completed_cells INTEGER NOT NULL DEFAULT 0,
  failure_summary_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
--> statement-breakpoint
CREATE TABLE research_improvement_candidates (
  id TEXT PRIMARY KEY,
  experiment_id TEXT,
  failure_class TEXT NOT NULL,
  title TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  dev_experiment TEXT NOT NULL,
  eval_criterion TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN experiment_id TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN agent_run_id TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN answer_unit TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN draft_answer TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN draft_unit TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN evidence_json TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN memory_hits_json TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN model_calls INTEGER;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN cost_json TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN failure_class TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN failure_detail TEXT;
--> statement-breakpoint
ALTER TABLE benchmark_runs ADD COLUMN grading_json TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX benchmark_runs_experiment_cell_idx
  ON benchmark_runs (experiment_id, problem_id, system);
--> statement-breakpoint
CREATE INDEX benchmark_runs_experiment_idx
  ON benchmark_runs (experiment_id, problem_id, system);
--> statement-breakpoint
CREATE INDEX research_versions_entity_idx
  ON research_versions (entity_type, entity_id, version);
