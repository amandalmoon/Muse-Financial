ALTER TABLE universe_members ADD COLUMN listed integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN in_sp500 integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN security_type text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN exchange text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN nasdaq_sector text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN industry text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN country text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN ipo_year integer;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN last_sale real;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN day_volume real;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN day_change_pct real;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN screener_at integer;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN provisional_grade text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN grade text;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN dollar_volume_60 real;
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN grade_as_of text;
--> statement-breakpoint
UPDATE universe_members SET listed = 1, in_sp500 = active, security_type = 'common' WHERE active = 1;
--> statement-breakpoint
CREATE INDEX universe_members_listed_type_idx ON universe_members (listed, security_type);
--> statement-breakpoint
CREATE INDEX universe_members_grade_idx ON universe_members (grade, provisional_grade);
--> statement-breakpoint
CREATE INDEX universe_members_market_cap_idx ON universe_members (market_cap DESC);
