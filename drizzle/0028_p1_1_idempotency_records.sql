-- P1-1 (action classification and high-risk action protection):
-- idempotency records for destructive deletes, expensive collection,
-- and base64 ingest. One row per caller-supplied (or payload-derived)
-- idempotency key: the payload hash detects key reuse with different
-- content, and the stored result is replayed instead of re-executing
-- on a duplicate call. Records are pruned after 30 days by the
-- helper that writes them. No existing table or row is touched.
CREATE TABLE `idempotency_records` (
  `key` text PRIMARY KEY NOT NULL,
  `action` text NOT NULL,
  `payload_hash` text NOT NULL,
  `result_json` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idempotency_records_created_idx` ON `idempotency_records` (`created_at`);
