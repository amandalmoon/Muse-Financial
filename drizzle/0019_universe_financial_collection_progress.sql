ALTER TABLE universe_members ADD COLUMN financial_fact_count INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN financial_fetched_at INTEGER;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN financial_error TEXT;
