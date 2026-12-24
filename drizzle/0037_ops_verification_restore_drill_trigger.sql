CREATE TABLE ops_verification_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'post-submit', 'restore-drill')),
  status TEXT NOT NULL CHECK (status IN ('pass', 'warn', 'fail')),
  summary TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  widened INTEGER NOT NULL DEFAULT 0 CHECK (widened IN (0, 1)),
  ran_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO ops_verification_runs_new (id, trigger, status, summary, checks_json, widened, ran_at)
SELECT id, trigger, status, summary, checks_json, widened, ran_at FROM ops_verification_runs;
--> statement-breakpoint
DROP TABLE ops_verification_runs;
--> statement-breakpoint
ALTER TABLE ops_verification_runs_new RENAME TO ops_verification_runs;
--> statement-breakpoint
CREATE INDEX ops_verification_runs_ran_idx ON ops_verification_runs (ran_at);
