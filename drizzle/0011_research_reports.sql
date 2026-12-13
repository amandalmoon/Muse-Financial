CREATE TABLE research_reports (
  id TEXT PRIMARY KEY,
  report_type TEXT NOT NULL,
  title TEXT NOT NULL,
  as_of TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  audit_json TEXT NOT NULL,
  data_fingerprint TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX research_reports_type_generated_idx ON research_reports (report_type, generated_at);
