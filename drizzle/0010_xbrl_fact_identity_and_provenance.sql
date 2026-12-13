ALTER TABLE company_financials ADD COLUMN taxonomy TEXT;
--> statement-breakpoint
ALTER TABLE company_financials ADD COLUMN concept_label TEXT;
--> statement-breakpoint
ALTER TABLE company_financials ADD COLUMN period_start_key TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE company_financials ADD COLUMN source_url TEXT;
--> statement-breakpoint
UPDATE company_financials SET period_start_key = COALESCE(period_start, '');
--> statement-breakpoint
DROP INDEX company_financials_dedupe_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX company_financials_dedupe_idx ON company_financials (ticker, concept, unit, period_start_key, period_end, filed, accession);
