CREATE TABLE action_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  recorded_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX action_telemetry_action_recorded_idx ON action_telemetry (action, recorded_at);
--> statement-breakpoint
CREATE INDEX action_telemetry_recorded_idx ON action_telemetry (recorded_at);
--> statement-breakpoint
CREATE TABLE client_error_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('render', 'window', 'unhandledrejection', 'mount')),
  message TEXT NOT NULL,
  stack TEXT,
  screen TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX client_error_reports_last_seen_idx ON client_error_reports (last_seen_at);
--> statement-breakpoint
CREATE TABLE restore_drills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_date TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('ok', 'partial', 'failed')),
  note TEXT,
  recorded_at INTEGER NOT NULL
);
