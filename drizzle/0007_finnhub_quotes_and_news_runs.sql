ALTER TABLE quotes ADD COLUMN source TEXT;
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN day_open REAL;
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN day_high REAL;
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN day_low REAL;
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN prev_close REAL;
--> statement-breakpoint
CREATE TABLE news_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER,
  finished_at INTEGER NOT NULL,
  inserted INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  excluded INTEGER NOT NULL,
  total_after INTEGER NOT NULL,
  verification_json TEXT,
  run_note TEXT
);
