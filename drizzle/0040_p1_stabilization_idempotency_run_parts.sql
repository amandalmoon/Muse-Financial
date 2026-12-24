-- P1 stabilization (2026-12-25): atomic idempotency claim +
-- per-run result parts.
--
-- idempotency_records gains claim state so the key is claimed in the
-- DB before the handler body runs: status in_progress/completed/
-- failed, the claiming owner_token, and its lease expiry. Existing
-- rows are completed results and keep replaying (status defaults to
-- 'completed', owner/lease stay null). result_json becomes nullable
-- because an in-progress claim has no result yet; the table is
-- rebuilt to drop the NOT NULL, copying every existing row.
CREATE TABLE `idempotency_records_new` (
  `key` text PRIMARY KEY NOT NULL,
  `action` text NOT NULL,
  `payload_hash` text NOT NULL,
  `result_json` text,
  `created_at` integer NOT NULL,
  `status` text DEFAULT 'completed' NOT NULL,
  `owner_token` text,
  `lease_expires_at` integer,
  `updated_at` integer,
  CONSTRAINT "idempotency_records_status_check" CHECK ("status" IN ('in_progress', 'completed', 'failed'))
);
--> statement-breakpoint
INSERT INTO `idempotency_records_new` (`key`, `action`, `payload_hash`, `result_json`, `created_at`, `status`, `owner_token`, `lease_expires_at`, `updated_at`)
SELECT `key`, `action`, `payload_hash`, `result_json`, `created_at`, 'completed', NULL, NULL, `created_at` FROM `idempotency_records`;
--> statement-breakpoint
DROP TABLE `idempotency_records`;
--> statement-breakpoint
ALTER TABLE `idempotency_records_new` RENAME TO `idempotency_records`;
--> statement-breakpoint
CREATE INDEX `idempotency_records_created_idx` ON `idempotency_records` (`created_at`);
--> statement-breakpoint
-- Expected result parts of one operation run (multi-callback
-- collections). Each callback records only its own part; the run
-- and job counters finalize once when all parts of that run arrive.
CREATE TABLE `operation_run_parts` (
  `run_id` integer NOT NULL REFERENCES `operation_runs`(`id`) ON DELETE CASCADE,
  `part_key` text NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `summary` text,
  `inserted` integer,
  `updated` integer,
  `excluded` integer,
  `error` text,
  `finished_at` integer,
  PRIMARY KEY (`run_id`, `part_key`),
  CONSTRAINT "operation_run_parts_status_check" CHECK ("status" IN ('pending', 'succeeded', 'failed'))
);
