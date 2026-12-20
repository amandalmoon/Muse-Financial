CREATE INDEX IF NOT EXISTS news_events_updated_idx ON news_events (updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_events_category_updated_idx ON news_events (category, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS filings_acceptance_idx ON filings (acceptance_datetime);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS policy_events_published_idx ON policy_events (published_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS operation_runs_job_started_idx ON operation_runs (job_key, started_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS provider_logs_provider_called_idx ON provider_logs (provider, called_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_sources_event_idx ON news_sources (event_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_claims_event_idx ON news_claims (event_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS news_updates_event_idx ON news_updates (event_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS calendar_events_date_idx ON calendar_events (event_date);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS company_financials_ticker_idx ON company_financials (ticker);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS benchmark_runs_experiment_idx ON benchmark_runs (experiment_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS research_versions_entity_idx ON research_versions (entity_type, entity_id);
