ALTER TABLE universe_members ADD COLUMN financial_latest_filed text;
--> statement-breakpoint
UPDATE universe_members
SET financial_fact_count = (
      SELECT count(*) FROM company_financials
      WHERE company_financials.ticker = universe_members.symbol
    ),
    financial_latest_filed = (
      SELECT max(filed) FROM company_financials
      WHERE company_financials.ticker = universe_members.symbol
    )
WHERE EXISTS (
  SELECT 1 FROM company_financials
  WHERE company_financials.ticker = universe_members.symbol
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS price_history_cover_idx
  ON price_history (symbol, date, close, volume, high, low);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS universe_members_active_cap_idx
  ON universe_members (active, market_cap DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS universe_members_listed_type_cap_idx
  ON universe_members (listed, security_type, market_cap DESC);
