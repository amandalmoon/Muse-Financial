CREATE TABLE research_experience (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  evidence TEXT NOT NULL,
  applicability TEXT NOT NULL,
  tags TEXT NOT NULL,
  source_ref TEXT,
  confidence TEXT NOT NULL DEFAULT 'single_case',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_questions (
  id TEXT PRIMARY KEY,
  phenomenon TEXT NOT NULL,
  question TEXT NOT NULL,
  competing_hypotheses TEXT NOT NULL,
  method TEXT NOT NULL,
  result TEXT,
  counter_evidence TEXT,
  uncertainty TEXT,
  follow_up TEXT,
  status TEXT NOT NULL DEFAULT 'testing',
  evidence_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE benchmark_problems (
  id TEXT PRIMARY KEY,
  set_type TEXT NOT NULL,
  category TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expected TEXT NOT NULL,
  data_ref TEXT,
  difficulty TEXT NOT NULL DEFAULT 'medium',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE benchmark_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_label TEXT NOT NULL,
  problem_id TEXT NOT NULL,
  system TEXT NOT NULL,
  answer TEXT NOT NULL,
  numeric_answer REAL,
  expected_value REAL,
  numeric_correct INTEGER,
  scores_json TEXT,
  grader_note TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE intelligence_audits (
  id TEXT PRIMARY KEY,
  generated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  data_fingerprint TEXT NOT NULL
);
