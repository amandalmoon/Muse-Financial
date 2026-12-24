CREATE TABLE ops_verification_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'post-submit')),
  status TEXT NOT NULL CHECK (status IN ('pass', 'warn', 'fail')),
  summary TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  widened INTEGER NOT NULL DEFAULT 0 CHECK (widened IN (0, 1)),
  ran_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX ops_verification_runs_ran_idx ON ops_verification_runs (ran_at);
--> statement-breakpoint
ALTER TABLE action_telemetry ADD COLUMN source TEXT NOT NULL DEFAULT 'client' CHECK (source IN ('client', 'server'));
