ALTER TABLE operation_job_state ADD COLUMN lease_owner TEXT;
--> statement-breakpoint
ALTER TABLE operation_job_state ADD COLUMN lease_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE operation_job_state ADD COLUMN heartbeat_at INTEGER;
--> statement-breakpoint
ALTER TABLE operation_job_state ADD COLUMN last_success_at INTEGER;
--> statement-breakpoint
INSERT INTO operation_job_state (job_key, enabled, auto_paused, consecutive_failures, last_success_at, updated_at)
SELECT
  'freedata:' || substr(key, length('freedata:last:') + 1),
  1,
  0,
  0,
  CAST(strftime('%s', value) AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM settings
WHERE key LIKE 'freedata:last:%'
ON CONFLICT(job_key) DO UPDATE SET
  last_success_at = excluded.last_success_at,
  updated_at = excluded.updated_at;
