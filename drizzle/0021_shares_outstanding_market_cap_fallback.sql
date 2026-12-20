ALTER TABLE universe_members ADD COLUMN market_cap_source TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_outstanding REAL;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_class TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_concept TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_period_end TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_filed TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_source_url TEXT;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_fetched_at INTEGER;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN shares_error TEXT;
--> statement-breakpoint
UPDATE universe_members SET market_cap_source = 'nasdaq' WHERE market_cap IS NOT NULL;
