CREATE TABLE news_events_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL,
  category TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  summary_ko TEXT NOT NULL,
  what_changed TEXT,
  why_it_matters TEXT,
  market_reaction TEXT,
  watch_next TEXT,
  event_time TEXT,
  importance INTEGER NOT NULL DEFAULT 3,
  verification_level TEXT NOT NULL,
  related_series TEXT,
  data_check TEXT,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (category IN ('markets', 'macro', 'monetary', 'politics', 'world', 'companies', 'risk')),
  CHECK (verification_level IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED')),
  CHECK (importance BETWEEN 1 AND 5)
)
--> statement-breakpoint
INSERT INTO news_events_p12_new (id, event_key, category, title_ko, summary_ko, what_changed, why_it_matters, market_reaction, watch_next, event_time, importance, verification_level, related_series, data_check, first_seen_at, updated_at)
SELECT id, event_key, category, title_ko, summary_ko, what_changed, why_it_matters, market_reaction, watch_next, event_time, importance, verification_level, related_series, data_check, first_seen_at, updated_at FROM news_events
--> statement-breakpoint
DROP TABLE news_events
--> statement-breakpoint
ALTER TABLE news_events_p12_new RENAME TO news_events
--> statement-breakpoint
CREATE UNIQUE INDEX news_event_key_idx ON news_events (event_key)
--> statement-breakpoint
CREATE INDEX news_events_category_updated_idx ON news_events (category, updated_at)
--> statement-breakpoint
CREATE INDEX news_events_updated_idx ON news_events (updated_at)
--> statement-breakpoint
CREATE TABLE indicator_series_p12_new (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  series_id TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  unit TEXT NOT NULL,
  frequency TEXT NOT NULL,
  seasonal TEXT NOT NULL,
  category TEXT NOT NULL,
  source_url TEXT NOT NULL,
  updated_at INTEGER,
  CHECK (frequency IN ('daily', 'weekly', 'monthly', 'quarterly', 'annual')),
  CHECK (seasonal IN ('SA', 'NSA', 'NA')),
  CHECK (category IN ('banking', 'business', 'commodity', 'credit', 'cycle', 'fiscal', 'fx', 'growth', 'household-credit', 'housing', 'income', 'index', 'investment', 'labor', 'liquidity', 'prices', 'productivity', 'rates', 'risk', 'sentiment', 'trade'))
)
--> statement-breakpoint
INSERT INTO indicator_series_p12_new (id, provider, series_id, title_ko, unit, frequency, seasonal, category, source_url, updated_at)
SELECT id, provider, series_id, title_ko, unit, frequency, seasonal, category, source_url, updated_at FROM indicator_series
--> statement-breakpoint
DROP TABLE indicator_series
--> statement-breakpoint
ALTER TABLE indicator_series_p12_new RENAME TO indicator_series
--> statement-breakpoint
CREATE TABLE research_hypotheses_p12_new (
  id TEXT PRIMARY KEY,
  study TEXT NOT NULL,
  question TEXT NOT NULL,
  prior_research TEXT NOT NULL,
  mechanism TEXT NOT NULL,
  required_data TEXT NOT NULL,
  method TEXT NOT NULL,
  competing TEXT NOT NULL,
  result TEXT,
  counter_evidence TEXT,
  failure_cause TEXT,
  uncertainty TEXT,
  status TEXT NOT NULL DEFAULT 'testing',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (status IN ('testing', 'supported', 'rejected', 'inconclusive'))
)
--> statement-breakpoint
INSERT INTO research_hypotheses_p12_new (id, study, question, prior_research, mechanism, required_data, method, competing, result, counter_evidence, failure_cause, uncertainty, status, created_at, updated_at)
SELECT id, study, question, prior_research, mechanism, required_data, method, competing, result, counter_evidence, failure_cause, uncertainty, status, created_at, updated_at FROM research_hypotheses
--> statement-breakpoint
DROP TABLE research_hypotheses
--> statement-breakpoint
ALTER TABLE research_hypotheses_p12_new RENAME TO research_hypotheses
--> statement-breakpoint
CREATE TABLE benchmark_problems_p12_new (
  id TEXT PRIMARY KEY,
  set_type TEXT NOT NULL,
  category TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expected TEXT NOT NULL,
  data_ref TEXT,
  difficulty TEXT NOT NULL DEFAULT 'medium',
  generator_json TEXT,
  created_at INTEGER NOT NULL,
  CHECK (set_type IN ('eval', 'dev')),
  CHECK (difficulty IN ('easy', 'medium', 'hard'))
)
--> statement-breakpoint
INSERT INTO benchmark_problems_p12_new (id, set_type, category, prompt, expected, data_ref, difficulty, generator_json, created_at)
SELECT id, set_type, category, prompt, expected, data_ref, difficulty, generator_json, created_at FROM benchmark_problems
--> statement-breakpoint
DROP TABLE benchmark_problems
--> statement-breakpoint
ALTER TABLE benchmark_problems_p12_new RENAME TO benchmark_problems
--> statement-breakpoint
CREATE TABLE benchmark_experiments_p12_new (
  id TEXT PRIMARY KEY,
  run_label TEXT NOT NULL UNIQUE,
  protocol TEXT NOT NULL,
  status TEXT NOT NULL,
  as_of TEXT NOT NULL,
  problem_ids_json TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  expected_cells INTEGER NOT NULL,
  completed_cells INTEGER NOT NULL DEFAULT 0,
  failure_summary_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  CHECK (status IN ('prepared', 'running', 'complete', 'partial', 'invalid'))
)
--> statement-breakpoint
INSERT INTO benchmark_experiments_p12_new (id, run_label, protocol, status, as_of, problem_ids_json, manifest_json, manifest_hash, expected_cells, completed_cells, failure_summary_json, created_at, updated_at, completed_at)
SELECT id, run_label, protocol, status, as_of, problem_ids_json, manifest_json, manifest_hash, expected_cells, completed_cells, failure_summary_json, created_at, updated_at, completed_at FROM benchmark_experiments
--> statement-breakpoint
DROP TABLE benchmark_experiments
--> statement-breakpoint
ALTER TABLE benchmark_experiments_p12_new RENAME TO benchmark_experiments
--> statement-breakpoint
CREATE TABLE empirical_experiments_p12_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  run_label TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  as_of TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  expected_cells INTEGER NOT NULL,
  completed_cells INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  CHECK (kind IN ('policy', 'transfer', 'independent_eval')),
  CHECK (status IN ('prepared', 'partial', 'complete'))
)
--> statement-breakpoint
INSERT INTO empirical_experiments_p12_new (id, kind, run_label, status, as_of, manifest_json, manifest_hash, expected_cells, completed_cells, created_at, updated_at, completed_at)
SELECT id, kind, run_label, status, as_of, manifest_json, manifest_hash, expected_cells, completed_cells, created_at, updated_at, completed_at FROM empirical_experiments
--> statement-breakpoint
DROP TABLE empirical_experiments
--> statement-breakpoint
ALTER TABLE empirical_experiments_p12_new RENAME TO empirical_experiments
--> statement-breakpoint
CREATE TABLE research_agent_runs_p12_new (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL,
  parent_run_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  as_of TEXT,
  trace_json TEXT NOT NULL,
  memory_hits_json TEXT,
  draft_answer TEXT,
  draft_numeric REAL,
  final_answer TEXT,
  final_numeric REAL,
  numeric_unit TEXT,
  verification_json TEXT,
  hypotheses_json TEXT,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  data_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (parent_run_id) REFERENCES research_agent_runs(id) ON DELETE SET NULL,
  CHECK (mode IN ('research', 'discovery', 'benchmark', 'reproduction')),
  CHECK (status IN ('succeeded', 'failed'))
)
--> statement-breakpoint
INSERT INTO research_agent_runs_p12_new (id, mode, question, status, parent_run_id, version, as_of, trace_json, memory_hits_json, draft_answer, draft_numeric, final_answer, final_numeric, numeric_unit, verification_json, hypotheses_json, tool_calls, duration_ms, data_fingerprint, created_at)
SELECT id, mode, question, status, parent_run_id, version, as_of, trace_json, memory_hits_json, draft_answer, draft_numeric, final_answer, final_numeric, numeric_unit, verification_json, hypotheses_json, tool_calls, duration_ms, data_fingerprint, created_at FROM research_agent_runs
--> statement-breakpoint
DROP TABLE research_agent_runs
--> statement-breakpoint
ALTER TABLE research_agent_runs_p12_new RENAME TO research_agent_runs
--> statement-breakpoint
CREATE TABLE news_sources_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  source_name TEXT NOT NULL,
  title TEXT,
  url TEXT NOT NULL,
  published_at TEXT,
  source_type TEXT NOT NULL,
  verification_level TEXT NOT NULL,
  FOREIGN KEY (event_id) REFERENCES news_events(id) ON DELETE CASCADE,
  CHECK (source_type IN ('official', 'media', 'specialist')),
  CHECK (verification_level IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED'))
)
--> statement-breakpoint
INSERT INTO news_sources_p12_new (id, event_id, source_name, title, url, published_at, source_type, verification_level)
SELECT id, event_id, source_name, title, url, published_at, source_type, verification_level FROM news_sources
--> statement-breakpoint
DROP TABLE news_sources
--> statement-breakpoint
ALTER TABLE news_sources_p12_new RENAME TO news_sources
--> statement-breakpoint
CREATE UNIQUE INDEX news_source_event_url_idx ON news_sources (event_id, url)
--> statement-breakpoint
CREATE INDEX news_sources_event_idx ON news_sources (event_id)
--> statement-breakpoint
CREATE TABLE news_claims_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  claim TEXT NOT NULL,
  verification_level TEXT NOT NULL,
  source_name TEXT,
  source_url TEXT,
  FOREIGN KEY (event_id) REFERENCES news_events(id) ON DELETE CASCADE,
  CHECK (verification_level IN ('PRIMARY_VERIFIED', 'INDEPENDENTLY_CORROBORATED', 'SINGLE_SOURCE', 'CONFLICT', 'UNVERIFIED'))
)
--> statement-breakpoint
INSERT INTO news_claims_p12_new (id, event_id, claim, verification_level, source_name, source_url)
SELECT id, event_id, claim, verification_level, source_name, source_url FROM news_claims
--> statement-breakpoint
DROP TABLE news_claims
--> statement-breakpoint
ALTER TABLE news_claims_p12_new RENAME TO news_claims
--> statement-breakpoint
CREATE INDEX news_claims_event_idx ON news_claims (event_id)
--> statement-breakpoint
CREATE TABLE news_updates_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  FOREIGN KEY (event_id) REFERENCES news_events(id) ON DELETE CASCADE
)
--> statement-breakpoint
INSERT INTO news_updates_p12_new (id, event_id, note, changed_at)
SELECT id, event_id, note, changed_at FROM news_updates
--> statement-breakpoint
DROP TABLE news_updates
--> statement-breakpoint
ALTER TABLE news_updates_p12_new RENAME TO news_updates
--> statement-breakpoint
CREATE INDEX news_updates_event_idx ON news_updates (event_id)
--> statement-breakpoint
CREATE TABLE user_state_p12_new (
  event_id INTEGER PRIMARY KEY,
  read INTEGER NOT NULL DEFAULT 0,
  bookmarked INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (event_id) REFERENCES news_events(id) ON DELETE CASCADE
)
--> statement-breakpoint
INSERT INTO user_state_p12_new (event_id, read, bookmarked, updated_at)
SELECT event_id, read, bookmarked, updated_at FROM user_state
--> statement-breakpoint
DROP TABLE user_state
--> statement-breakpoint
ALTER TABLE user_state_p12_new RENAME TO user_state
--> statement-breakpoint
CREATE TABLE news_ticker_tags_p12_new (
  event_id INTEGER NOT NULL,
  ticker TEXT NOT NULL,
  source TEXT NOT NULL,
  confidence REAL,
  evidence TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (event_id) REFERENCES news_events(id) ON DELETE CASCADE,
  CHECK (source IN ('auto', 'manual')),
  CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1)
)
--> statement-breakpoint
INSERT INTO news_ticker_tags_p12_new (event_id, ticker, source, confidence, evidence, created_at)
SELECT event_id, ticker, source, confidence, evidence, created_at FROM news_ticker_tags
--> statement-breakpoint
DROP TABLE news_ticker_tags
--> statement-breakpoint
ALTER TABLE news_ticker_tags_p12_new RENAME TO news_ticker_tags
--> statement-breakpoint
CREATE UNIQUE INDEX news_ticker_tags_unique_idx ON news_ticker_tags(event_id, ticker)
--> statement-breakpoint
CREATE INDEX news_ticker_tags_ticker_idx ON news_ticker_tags(ticker, event_id)
--> statement-breakpoint
CREATE TABLE indicator_observations_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_pk TEXT NOT NULL,
  period_date TEXT NOT NULL,
  period_label TEXT NOT NULL,
  value REAL NOT NULL,
  release_date TEXT,
  fetched_at INTEGER NOT NULL,
  FOREIGN KEY (series_pk) REFERENCES indicator_series(id) ON DELETE RESTRICT
)
--> statement-breakpoint
INSERT INTO indicator_observations_p12_new (id, series_pk, period_date, period_label, value, release_date, fetched_at)
SELECT id, series_pk, period_date, period_label, value, release_date, fetched_at FROM indicator_observations
--> statement-breakpoint
DROP TABLE indicator_observations
--> statement-breakpoint
ALTER TABLE indicator_observations_p12_new RENAME TO indicator_observations
--> statement-breakpoint
CREATE UNIQUE INDEX obs_series_period_idx ON indicator_observations (series_pk, period_date)
--> statement-breakpoint
CREATE TABLE indicator_vintages_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_pk TEXT NOT NULL,
  period_date TEXT NOT NULL,
  value REAL NOT NULL,
  realtime_start TEXT NOT NULL,
  realtime_end TEXT,
  fetched_at INTEGER NOT NULL,
  FOREIGN KEY (series_pk) REFERENCES indicator_series(id) ON DELETE RESTRICT
)
--> statement-breakpoint
INSERT INTO indicator_vintages_p12_new (id, series_pk, period_date, value, realtime_start, realtime_end, fetched_at)
SELECT id, series_pk, period_date, value, realtime_start, realtime_end, fetched_at FROM indicator_vintages
--> statement-breakpoint
DROP TABLE indicator_vintages
--> statement-breakpoint
ALTER TABLE indicator_vintages_p12_new RENAME TO indicator_vintages
--> statement-breakpoint
CREATE UNIQUE INDEX vintage_series_period_start_idx ON indicator_vintages (series_pk, period_date, realtime_start)
--> statement-breakpoint
CREATE TABLE research_forecasts_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hypothesis_id TEXT,
  target_label TEXT NOT NULL,
  target_series TEXT,
  horizon_date TEXT NOT NULL,
  predicted_value REAL NOT NULL,
  unit TEXT NOT NULL,
  basis TEXT NOT NULL,
  vintage_note TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  actual_value REAL,
  actual_date TEXT,
  evaluated_at INTEGER,
  error REAL,
  abs_error REAL,
  FOREIGN KEY (hypothesis_id) REFERENCES research_hypotheses(id) ON DELETE SET NULL
)
--> statement-breakpoint
INSERT INTO research_forecasts_p12_new (id, hypothesis_id, target_label, target_series, horizon_date, predicted_value, unit, basis, vintage_note, created_at, actual_value, actual_date, evaluated_at, error, abs_error)
SELECT id, hypothesis_id, target_label, target_series, horizon_date, predicted_value, unit, basis, vintage_note, created_at, actual_value, actual_date, evaluated_at, error, abs_error FROM research_forecasts
--> statement-breakpoint
DROP TABLE research_forecasts
--> statement-breakpoint
ALTER TABLE research_forecasts_p12_new RENAME TO research_forecasts
--> statement-breakpoint
CREATE TABLE benchmark_runs_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_label TEXT NOT NULL,
  problem_id TEXT NOT NULL,
  system TEXT NOT NULL,
  answer TEXT NOT NULL,
  numeric_answer REAL,
  expected_value REAL,
  numeric_correct INTEGER,
  scores_json TEXT,
  grader_note TEXT,
  protocol TEXT NOT NULL DEFAULT 'legacy',
  draft_numeric_answer REAL,
  draft_correct INTEGER,
  tool_calls INTEGER,
  duration_ms INTEGER,
  prompt_hash TEXT,
  conditions_json TEXT,
  created_at INTEGER NOT NULL,
  experiment_id TEXT,
  agent_run_id TEXT,
  answer_unit TEXT,
  draft_answer TEXT,
  draft_unit TEXT,
  evidence_json TEXT,
  memory_hits_json TEXT,
  model_calls INTEGER,
  cost_json TEXT,
  failure_class TEXT,
  failure_detail TEXT,
  grading_json TEXT,
  FOREIGN KEY (problem_id) REFERENCES benchmark_problems(id) ON DELETE RESTRICT,
  FOREIGN KEY (experiment_id) REFERENCES benchmark_experiments(id) ON DELETE RESTRICT,
  FOREIGN KEY (agent_run_id) REFERENCES research_agent_runs(id) ON DELETE SET NULL,
  CHECK (system IN ('A', 'B', 'C', 'D', 'E')),
  CHECK (protocol IN ('legacy', 'v2', 'v3', 'v3.0'))
)
--> statement-breakpoint
INSERT INTO benchmark_runs_p12_new (id, run_label, problem_id, system, answer, numeric_answer, expected_value, numeric_correct, scores_json, grader_note, protocol, draft_numeric_answer, draft_correct, tool_calls, duration_ms, prompt_hash, conditions_json, created_at, experiment_id, agent_run_id, answer_unit, draft_answer, draft_unit, evidence_json, memory_hits_json, model_calls, cost_json, failure_class, failure_detail, grading_json)
SELECT id, run_label, problem_id, system, answer, numeric_answer, expected_value, numeric_correct, scores_json, grader_note, protocol, draft_numeric_answer, draft_correct, tool_calls, duration_ms, prompt_hash, conditions_json, created_at, experiment_id, agent_run_id, answer_unit, draft_answer, draft_unit, evidence_json, memory_hits_json, model_calls, cost_json, failure_class, failure_detail, grading_json FROM benchmark_runs
--> statement-breakpoint
DROP TABLE benchmark_runs
--> statement-breakpoint
ALTER TABLE benchmark_runs_p12_new RENAME TO benchmark_runs
--> statement-breakpoint
CREATE UNIQUE INDEX benchmark_runs_experiment_cell_idx ON benchmark_runs (experiment_id, problem_id, system)
--> statement-breakpoint
CREATE INDEX benchmark_runs_experiment_idx ON benchmark_runs (experiment_id, problem_id, system)
--> statement-breakpoint
CREATE TABLE research_improvement_candidates_p12_new (
  id TEXT PRIMARY KEY,
  experiment_id TEXT,
  failure_class TEXT NOT NULL,
  title TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  dev_experiment TEXT NOT NULL,
  eval_criterion TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (experiment_id) REFERENCES benchmark_experiments(id) ON DELETE SET NULL,
  CHECK (status IN ('proposed', 'dev_testing', 'dev_no_improvement', 'eval_testing', 'supported', 'rejected', 'inconclusive'))
)
--> statement-breakpoint
INSERT INTO research_improvement_candidates_p12_new (id, experiment_id, failure_class, title, hypothesis, dev_experiment, eval_criterion, status, result, created_at, updated_at)
SELECT id, experiment_id, failure_class, title, hypothesis, dev_experiment, eval_criterion, status, result, created_at, updated_at FROM research_improvement_candidates
--> statement-breakpoint
DROP TABLE research_improvement_candidates
--> statement-breakpoint
ALTER TABLE research_improvement_candidates_p12_new RENAME TO research_improvement_candidates
--> statement-breakpoint
CREATE TABLE empirical_cells_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id TEXT NOT NULL,
  problem_id TEXT NOT NULL,
  condition TEXT NOT NULL,
  answer TEXT NOT NULL,
  draft_answer TEXT,
  numeric_answer REAL,
  answer_unit TEXT,
  expected_value REAL,
  correct INTEGER NOT NULL,
  score REAL NOT NULL,
  failure_class TEXT,
  failure_detail TEXT,
  evidence_json TEXT,
  memory_hits_json TEXT,
  model_calls INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  prompt_hash TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (experiment_id) REFERENCES empirical_experiments(id) ON DELETE RESTRICT,
  CHECK (score BETWEEN 0 AND 1)
)
--> statement-breakpoint
INSERT INTO empirical_cells_p12_new (id, experiment_id, problem_id, condition, answer, draft_answer, numeric_answer, answer_unit, expected_value, correct, score, failure_class, failure_detail, evidence_json, memory_hits_json, model_calls, tool_calls, duration_ms, prompt_hash, created_at)
SELECT id, experiment_id, problem_id, condition, answer, draft_answer, numeric_answer, answer_unit, expected_value, correct, score, failure_class, failure_detail, evidence_json, memory_hits_json, model_calls, tool_calls, duration_ms, prompt_hash, created_at FROM empirical_cells
--> statement-breakpoint
DROP TABLE empirical_cells
--> statement-breakpoint
ALTER TABLE empirical_cells_p12_new RENAME TO empirical_cells
--> statement-breakpoint
CREATE UNIQUE INDEX empirical_cells_unique_idx ON empirical_cells (experiment_id, problem_id, condition)
--> statement-breakpoint
CREATE TABLE policy_events_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  agency TEXT,
  published_at TEXT,
  effective_date TEXT,
  comment_close_date TEXT,
  url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (kind IN ('executive_order', 'rule', 'proposed_rule', 'notice', 'presidential', 'fed_release', 'fed_monetary', 'fomc', 'fomc_minutes', 'bill'))
)
--> statement-breakpoint
INSERT INTO policy_events_p12_new (id, provider, external_id, kind, title, summary, agency, published_at, effective_date, comment_close_date, url, fetched_at)
SELECT id, provider, external_id, kind, title, summary, agency, published_at, effective_date, comment_close_date, url, fetched_at FROM policy_events
--> statement-breakpoint
DROP TABLE policy_events
--> statement-breakpoint
ALTER TABLE policy_events_p12_new RENAME TO policy_events
--> statement-breakpoint
CREATE UNIQUE INDEX policy_provider_external_idx ON policy_events (provider, external_id)
--> statement-breakpoint
CREATE INDEX policy_events_published_idx ON policy_events (published_at)
--> statement-breakpoint
CREATE TABLE quotes_p12_new (
  symbol TEXT PRIMARY KEY,
  label_ko TEXT NOT NULL,
  group_name TEXT NOT NULL,
  name TEXT,
  price REAL,
  change REAL,
  change_percent REAL,
  currency TEXT,
  market_status TEXT,
  as_of TEXT,
  history_json TEXT,
  fetched_at INTEGER,
  last_error TEXT,
  source TEXT,
  day_open REAL,
  day_high REAL,
  day_low REAL,
  prev_close REAL,
  CHECK (group_name IN ('index', 'sector', 'stock', 'macro', 'watchlist')),
  CHECK (source IS NULL OR source IN ('finnhub', 'finance'))
)
--> statement-breakpoint
INSERT INTO quotes_p12_new (symbol, label_ko, group_name, name, price, change, change_percent, currency, market_status, as_of, history_json, fetched_at, last_error, source, day_open, day_high, day_low, prev_close)
SELECT symbol, label_ko, group_name, name, price, change, change_percent, currency, market_status, as_of, history_json, fetched_at, last_error, source, day_open, day_high, day_low, prev_close FROM quotes
--> statement-breakpoint
DROP TABLE quotes
--> statement-breakpoint
ALTER TABLE quotes_p12_new RENAME TO quotes
--> statement-breakpoint
CREATE TABLE universe_members_p12_new (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sector TEXT,
  sub_industry TEXT,
  cik TEXT,
  date_added TEXT,
  market_cap REAL,
  active INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  price_first_date TEXT,
  price_last_date TEXT,
  price_rows INTEGER NOT NULL DEFAULT 0,
  price_backfilled_at INTEGER,
  price_fetched_at INTEGER,
  price_error TEXT,
  financial_fact_count INTEGER NOT NULL DEFAULT 0,
  financial_latest_filed TEXT,
  financial_fetched_at INTEGER,
  financial_error TEXT,
  listed INTEGER NOT NULL DEFAULT 0,
  in_sp500 INTEGER NOT NULL DEFAULT 0,
  security_type TEXT,
  exchange TEXT,
  nasdaq_sector TEXT,
  industry TEXT,
  country TEXT,
  ipo_year INTEGER,
  last_sale REAL,
  day_volume REAL,
  day_change_pct REAL,
  screener_at INTEGER,
  provisional_grade TEXT,
  grade TEXT,
  dollar_volume_60 REAL,
  grade_as_of TEXT,
  market_cap_source TEXT,
  shares_outstanding REAL,
  shares_class TEXT,
  shares_concept TEXT,
  shares_period_end TEXT,
  shares_filed TEXT,
  shares_source_url TEXT,
  shares_fetched_at INTEGER,
  shares_error TEXT,
  CHECK (security_type IS NULL OR security_type IN ('common', 'adr', 'preferred', 'warrant', 'unit', 'right', 'note', 'fund')),
  CHECK (provisional_grade IS NULL OR provisional_grade IN ('core', 'extended', 'watch', 'excluded', 'unclassified')),
  CHECK (grade IS NULL OR grade IN ('core', 'extended', 'watch', 'excluded', 'unclassified')),
  CHECK (market_cap_source IS NULL OR market_cap_source IN ('nasdaq', 'shares_x_price'))
)
--> statement-breakpoint
INSERT INTO universe_members_p12_new (symbol, name, sector, sub_industry, cik, date_added, market_cap, active, first_seen_at, last_seen_at, price_first_date, price_last_date, price_rows, price_backfilled_at, price_fetched_at, price_error, financial_fact_count, financial_latest_filed, financial_fetched_at, financial_error, listed, in_sp500, security_type, exchange, nasdaq_sector, industry, country, ipo_year, last_sale, day_volume, day_change_pct, screener_at, provisional_grade, grade, dollar_volume_60, grade_as_of, market_cap_source, shares_outstanding, shares_class, shares_concept, shares_period_end, shares_filed, shares_source_url, shares_fetched_at, shares_error)
SELECT symbol, name, sector, sub_industry, cik, date_added, market_cap, active, first_seen_at, last_seen_at, price_first_date, price_last_date, price_rows, price_backfilled_at, price_fetched_at, price_error, financial_fact_count, financial_latest_filed, financial_fetched_at, financial_error, listed, in_sp500, security_type, exchange, nasdaq_sector, industry, country, ipo_year, last_sale, day_volume, day_change_pct, screener_at, provisional_grade, grade, dollar_volume_60, grade_as_of, market_cap_source, shares_outstanding, shares_class, shares_concept, shares_period_end, shares_filed, shares_source_url, shares_fetched_at, shares_error FROM universe_members
--> statement-breakpoint
DROP TABLE universe_members
--> statement-breakpoint
ALTER TABLE universe_members_p12_new RENAME TO universe_members
--> statement-breakpoint
CREATE INDEX universe_members_active_cap_idx ON universe_members (active, market_cap DESC)
--> statement-breakpoint
CREATE INDEX universe_members_grade_idx ON universe_members (grade, provisional_grade)
--> statement-breakpoint
CREATE INDEX universe_members_listed_type_cap_idx ON universe_members (listed, security_type, market_cap DESC)
--> statement-breakpoint
CREATE INDEX universe_members_listed_type_idx ON universe_members (listed, security_type)
--> statement-breakpoint
CREATE INDEX universe_members_market_cap_idx ON universe_members (market_cap DESC)
--> statement-breakpoint
CREATE TABLE bills_p12_new (
  id TEXT PRIMARY KEY,
  congress INTEGER NOT NULL,
  type TEXT NOT NULL,
  number TEXT NOT NULL,
  title TEXT NOT NULL,
  introduced_date TEXT,
  origin_chamber TEXT,
  sponsor_name TEXT,
  sponsor_party TEXT,
  sponsor_state TEXT,
  committees_json TEXT,
  policy_area TEXT,
  cosponsors_count INTEGER,
  latest_action_date TEXT,
  latest_action_text TEXT,
  stage TEXT NOT NULL,
  actions_json TEXT,
  laws_json TEXT,
  url TEXT NOT NULL,
  update_date TEXT,
  fetched_at INTEGER NOT NULL,
  CHECK (stage IN ('introduced', 'committee', 'passed_house', 'passed_senate', 'passed_both', 'presented', 'signed', 'law', 'vetoed', 'other'))
)
--> statement-breakpoint
INSERT INTO bills_p12_new (id, congress, type, number, title, introduced_date, origin_chamber, sponsor_name, sponsor_party, sponsor_state, committees_json, policy_area, cosponsors_count, latest_action_date, latest_action_text, stage, actions_json, laws_json, url, update_date, fetched_at)
SELECT id, congress, type, number, title, introduced_date, origin_chamber, sponsor_name, sponsor_party, sponsor_state, committees_json, policy_area, cosponsors_count, latest_action_date, latest_action_text, stage, actions_json, laws_json, url, update_date, fetched_at FROM bills
--> statement-breakpoint
DROP TABLE bills
--> statement-breakpoint
ALTER TABLE bills_p12_new RENAME TO bills
--> statement-breakpoint
CREATE TABLE calendar_events_p12_new (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  title_en TEXT,
  event_date TEXT NOT NULL,
  event_time_et TEXT,
  starts_at_utc TEXT,
  reference_period TEXT,
  confirmed INTEGER NOT NULL DEFAULT 1,
  source_url TEXT NOT NULL,
  related_series TEXT,
  consensus_value REAL,
  consensus_note TEXT,
  previous_date TEXT,
  change_note TEXT,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (kind IN ('indicator', 'fomc', 'fomc_minutes', 'auction', 'hearing', 'earnings', 'deadline')),
  CHECK (source IN ('bls', 'bea', 'fed', 'fedreg', 'census', 'eia', 'treasury', 'congress', 'earnings', 'finnhub', 'fred'))
)
--> statement-breakpoint
INSERT INTO calendar_events_p12_new (id, source, kind, title_ko, title_en, event_date, event_time_et, starts_at_utc, reference_period, confirmed, source_url, related_series, consensus_value, consensus_note, previous_date, change_note, first_seen_at, updated_at)
SELECT id, source, kind, title_ko, title_en, event_date, event_time_et, starts_at_utc, reference_period, confirmed, source_url, related_series, consensus_value, consensus_note, previous_date, change_note, first_seen_at, updated_at FROM calendar_events
--> statement-breakpoint
DROP TABLE calendar_events
--> statement-breakpoint
ALTER TABLE calendar_events_p12_new RENAME TO calendar_events
--> statement-breakpoint
CREATE INDEX calendar_events_date_idx ON calendar_events (event_date)
--> statement-breakpoint
CREATE TABLE operation_runs_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  summary TEXT,
  inserted INTEGER,
  updated INTEGER,
  excluded INTEGER,
  api_calls INTEGER,
  agent_tasks INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  detail_json TEXT,
  CHECK (status IN ('running', 'succeeded', 'failed', 'blocked')),
  CHECK (trigger IN ('auto', 'manual', 'release', 'close', 'weekly', 'bootstrap', 'ingest', 'scheduled'))
)
--> statement-breakpoint
INSERT INTO operation_runs_p12_new (id, job_key, trigger, status, started_at, finished_at, summary, inserted, updated, excluded, api_calls, agent_tasks, error, detail_json)
SELECT id, job_key, trigger, status, started_at, finished_at, summary, inserted, updated, excluded, api_calls, agent_tasks, error, detail_json FROM operation_runs
--> statement-breakpoint
DROP TABLE operation_runs
--> statement-breakpoint
ALTER TABLE operation_runs_p12_new RENAME TO operation_runs
--> statement-breakpoint
CREATE INDEX operation_runs_job_started_idx ON operation_runs (job_key, started_at)
--> statement-breakpoint
CREATE TABLE backfill_jobs_p12_new (
  job_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  checkpoint TEXT,
  detail_json TEXT,
  counts_json TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  error TEXT,
  CHECK (status IN ('running', 'succeeded', 'partial', 'failed'))
)
--> statement-breakpoint
INSERT INTO backfill_jobs_p12_new (job_key, provider, status, checkpoint, detail_json, counts_json, started_at, finished_at, updated_at, error)
SELECT job_key, provider, status, checkpoint, detail_json, counts_json, started_at, finished_at, updated_at, error FROM backfill_jobs
--> statement-breakpoint
DROP TABLE backfill_jobs
--> statement-breakpoint
ALTER TABLE backfill_jobs_p12_new RENAME TO backfill_jobs
--> statement-breakpoint
CREATE TABLE historical_events_p12_new (
  id TEXT PRIMARY KEY,
  event_date TEXT NOT NULL,
  first_public_date TEXT,
  category TEXT NOT NULL,
  title_ko TEXT NOT NULL,
  institution TEXT,
  description_ko TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_name TEXT,
  verification TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (category IN ('recession', 'crisis', 'monetary', 'inflation', 'legislation', 'trade', 'geopolitics'))
)
--> statement-breakpoint
INSERT INTO historical_events_p12_new (id, event_date, first_public_date, category, title_ko, institution, description_ko, source_url, source_name, verification, fetched_at)
SELECT id, event_date, first_public_date, category, title_ko, institution, description_ko, source_url, source_name, verification, fetched_at FROM historical_events
--> statement-breakpoint
DROP TABLE historical_events
--> statement-breakpoint
ALTER TABLE historical_events_p12_new RENAME TO historical_events
--> statement-breakpoint
CREATE TABLE research_reports_p12_new (
  id TEXT PRIMARY KEY,
  report_type TEXT NOT NULL,
  title TEXT NOT NULL,
  as_of TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  audit_json TEXT NOT NULL,
  data_fingerprint TEXT NOT NULL,
  CHECK (report_type IN ('daily', 'macro', 'risk', 'bundle'))
)
--> statement-breakpoint
INSERT INTO research_reports_p12_new (id, report_type, title, as_of, generated_at, payload_json, audit_json, data_fingerprint)
SELECT id, report_type, title, as_of, generated_at, payload_json, audit_json, data_fingerprint FROM research_reports
--> statement-breakpoint
DROP TABLE research_reports
--> statement-breakpoint
ALTER TABLE research_reports_p12_new RENAME TO research_reports
--> statement-breakpoint
CREATE INDEX research_reports_type_generated_idx ON research_reports (report_type, generated_at)
--> statement-breakpoint
CREATE TABLE research_experience_p12_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  evidence TEXT NOT NULL,
  applicability TEXT NOT NULL,
  tags TEXT NOT NULL,
  source_ref TEXT,
  confidence TEXT NOT NULL DEFAULT 'single_case',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (kind IN ('success_method', 'failed_model', 'refuted_hypothesis', 'data_limit', 'calc_error', 'correction')),
  CHECK (confidence IN ('single_case', 'repeated', 'counterexample_checked'))
)
--> statement-breakpoint
INSERT INTO research_experience_p12_new (id, kind, title, detail, evidence, applicability, tags, source_ref, confidence, created_at, updated_at)
SELECT id, kind, title, detail, evidence, applicability, tags, source_ref, confidence, created_at, updated_at FROM research_experience
--> statement-breakpoint
DROP TABLE research_experience
--> statement-breakpoint
ALTER TABLE research_experience_p12_new RENAME TO research_experience
--> statement-breakpoint
CREATE TABLE research_questions_p12_new (
  id TEXT PRIMARY KEY,
  phenomenon TEXT NOT NULL,
  question TEXT NOT NULL,
  competing_hypotheses TEXT NOT NULL,
  method TEXT NOT NULL,
  result TEXT,
  counter_evidence TEXT,
  uncertainty TEXT,
  follow_up TEXT,
  status TEXT NOT NULL DEFAULT 'testing',
  evidence_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (status IN ('discovered', 'testing', 'supported', 'rejected', 'inconclusive'))
)
--> statement-breakpoint
INSERT INTO research_questions_p12_new (id, phenomenon, question, competing_hypotheses, method, result, counter_evidence, uncertainty, follow_up, status, evidence_json, created_at, updated_at)
SELECT id, phenomenon, question, competing_hypotheses, method, result, counter_evidence, uncertainty, follow_up, status, evidence_json, created_at, updated_at FROM research_questions
--> statement-breakpoint
DROP TABLE research_questions
--> statement-breakpoint
ALTER TABLE research_questions_p12_new RENAME TO research_questions
--> statement-breakpoint
CREATE TABLE research_versions_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  change_note TEXT,
  created_at INTEGER NOT NULL,
  CHECK (entity_type IN ('hypothesis', 'question', 'experience'))
)
--> statement-breakpoint
INSERT INTO research_versions_p12_new (id, entity_type, entity_id, version, snapshot_json, change_note, created_at)
SELECT id, entity_type, entity_id, version, snapshot_json, change_note, created_at FROM research_versions
--> statement-breakpoint
DROP TABLE research_versions
--> statement-breakpoint
ALTER TABLE research_versions_p12_new RENAME TO research_versions
--> statement-breakpoint
CREATE INDEX research_versions_entity_idx ON research_versions (entity_type, entity_id, version)
--> statement-breakpoint
CREATE TABLE empirical_reviews_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cell_ref TEXT NOT NULL,
  review_kind TEXT NOT NULL,
  verdict TEXT NOT NULL,
  score REAL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (review_kind IN ('semantic', 'failure_reclassification'))
)
--> statement-breakpoint
INSERT INTO empirical_reviews_p12_new (id, cell_ref, review_kind, verdict, score, detail_json, created_at)
SELECT id, cell_ref, review_kind, verdict, score, detail_json, created_at FROM empirical_reviews
--> statement-breakpoint
DROP TABLE empirical_reviews
--> statement-breakpoint
ALTER TABLE empirical_reviews_p12_new RENAME TO empirical_reviews
--> statement-breakpoint
CREATE UNIQUE INDEX empirical_reviews_unique_idx ON empirical_reviews (cell_ref, review_kind)
--> statement-breakpoint
CREATE TABLE adjusted_prices_p12_new (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  close REAL,
  adj_close REAL NOT NULL,
  dividend REAL,
  split_factor REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (source IN ('yahoo-chart', 'nasdaq-dividend-calendar'))
)
--> statement-breakpoint
INSERT INTO adjusted_prices_p12_new (symbol, date, close, adj_close, dividend, split_factor, source, fetched_at)
SELECT symbol, date, close, adj_close, dividend, split_factor, source, fetched_at FROM adjusted_prices
--> statement-breakpoint
DROP TABLE adjusted_prices
--> statement-breakpoint
ALTER TABLE adjusted_prices_p12_new RENAME TO adjusted_prices
--> statement-breakpoint
CREATE UNIQUE INDEX adjusted_prices_symbol_date_source_idx ON adjusted_prices(symbol, date, source)
--> statement-breakpoint
CREATE INDEX adjusted_prices_symbol_date_idx ON adjusted_prices(symbol, date)
--> statement-breakpoint
CREATE TABLE corporate_actions_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  event_date TEXT NOT NULL,
  action_type TEXT NOT NULL,
  amount REAL,
  ratio REAL,
  source TEXT NOT NULL,
  source_url TEXT,
  fetched_at INTEGER NOT NULL,
  CHECK (action_type IN ('dividend', 'split'))
)
--> statement-breakpoint
INSERT INTO corporate_actions_p12_new (id, symbol, event_date, action_type, amount, ratio, source, source_url, fetched_at)
SELECT id, symbol, event_date, action_type, amount, ratio, source, source_url, fetched_at FROM corporate_actions
--> statement-breakpoint
DROP TABLE corporate_actions
--> statement-breakpoint
ALTER TABLE corporate_actions_p12_new RENAME TO corporate_actions
--> statement-breakpoint
CREATE UNIQUE INDEX corporate_actions_unique_idx ON corporate_actions(symbol, event_date, action_type, source)
--> statement-breakpoint
CREATE TABLE quarantine_reviews_p12_new (
  item_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  metric TEXT NOT NULL,
  metric_label_ko TEXT NOT NULL,
  value REAL,
  gate_status TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  source_surface TEXT NOT NULL,
  as_of TEXT,
  review_state TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  reviewed_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (gate_status IN ('caution', 'quarantined')),
  CHECK (source_surface IN ('screener', 'practitioner'))
)
--> statement-breakpoint
INSERT INTO quarantine_reviews_p12_new (item_key, symbol, metric, metric_label_ko, value, gate_status, reasons_json, source_surface, as_of, review_state, note, reviewed_at, first_seen_at, updated_at)
SELECT item_key, symbol, metric, metric_label_ko, value, gate_status, reasons_json, source_surface, as_of, review_state, note, reviewed_at, first_seen_at, updated_at FROM quarantine_reviews
--> statement-breakpoint
DROP TABLE quarantine_reviews
--> statement-breakpoint
ALTER TABLE quarantine_reviews_p12_new RENAME TO quarantine_reviews
--> statement-breakpoint
CREATE INDEX quarantine_reviews_state_idx ON quarantine_reviews(review_state, gate_status)
--> statement-breakpoint
CREATE TABLE portfolio_transactions_p12_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  symbol TEXT,
  kind TEXT NOT NULL,
  quantity REAL,
  price REAL,
  amount_usd REAL NOT NULL,
  fee_usd REAL NOT NULL DEFAULT 0,
  fx_rate REAL,
  note TEXT,
  created_at INTEGER NOT NULL,
  CHECK (kind IN ('buy', 'sell', 'dividend', 'fee', 'deposit', 'withdrawal', 'interest', 'tax'))
)
--> statement-breakpoint
INSERT INTO portfolio_transactions_p12_new (id, trade_date, symbol, kind, quantity, price, amount_usd, fee_usd, fx_rate, note, created_at)
SELECT id, trade_date, symbol, kind, quantity, price, amount_usd, fee_usd, fx_rate, note, created_at FROM portfolio_transactions
--> statement-breakpoint
DROP TABLE portfolio_transactions
--> statement-breakpoint
ALTER TABLE portfolio_transactions_p12_new RENAME TO portfolio_transactions
--> statement-breakpoint
CREATE INDEX portfolio_transactions_date_idx ON portfolio_transactions(trade_date, id)
--> statement-breakpoint
CREATE TABLE financials_normalization_state_p12_new (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'not_started',
  phase TEXT NOT NULL DEFAULT 'copy',
  cursor_ticker TEXT,
  tickers_total INTEGER NOT NULL DEFAULT 0,
  tickers_done INTEGER NOT NULL DEFAULT 0,
  rows_copied INTEGER NOT NULL DEFAULT 0,
  chunk_failures INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  detail_json TEXT,
  error TEXT,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK (status IN ('not_started', 'running', 'complete', 'failed')),
  CHECK (phase IN ('copy', 'verify', 'delta', 'finalize', 'done'))
)
--> statement-breakpoint
INSERT INTO financials_normalization_state_p12_new (id, status, phase, cursor_ticker, tickers_total, tickers_done, rows_copied, chunk_failures, lease_until, detail_json, error, started_at, updated_at, finished_at)
SELECT id, status, phase, cursor_ticker, tickers_total, tickers_done, rows_copied, chunk_failures, lease_until, detail_json, error, started_at, updated_at, finished_at FROM financials_normalization_state
--> statement-breakpoint
DROP TABLE financials_normalization_state
--> statement-breakpoint
ALTER TABLE financials_normalization_state_p12_new RENAME TO financials_normalization_state
--> statement-breakpoint
CREATE TABLE vix_term_structure_p12_new (
  date TEXT NOT NULL,
  tenor TEXT NOT NULL,
  close REAL NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (tenor IN ('VIX9D', 'VIX', 'VIX3M', 'VIX6M', 'VIX1Y'))
)
--> statement-breakpoint
INSERT INTO vix_term_structure_p12_new (date, tenor, close, source, fetched_at)
SELECT date, tenor, close, source, fetched_at FROM vix_term_structure
--> statement-breakpoint
DROP TABLE vix_term_structure
--> statement-breakpoint
ALTER TABLE vix_term_structure_p12_new RENAME TO vix_term_structure
--> statement-breakpoint
CREATE UNIQUE INDEX vix_term_date_tenor_source_idx ON vix_term_structure (date, tenor, source)
--> statement-breakpoint
CREATE TABLE nyfed_rates_p12_new (
  rate_type TEXT NOT NULL,
  date TEXT NOT NULL,
  percent_rate REAL NOT NULL,
  percentile1 REAL,
  percentile25 REAL,
  percentile75 REAL,
  percentile99 REAL,
  volume_billions REAL,
  target_from REAL,
  target_to REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (rate_type IN ('SOFR', 'TGCR', 'BGCR', 'EFFR', 'OBFR'))
)
--> statement-breakpoint
INSERT INTO nyfed_rates_p12_new (rate_type, date, percent_rate, percentile1, percentile25, percentile75, percentile99, volume_billions, target_from, target_to, source, fetched_at)
SELECT rate_type, date, percent_rate, percentile1, percentile25, percentile75, percentile99, volume_billions, target_from, target_to, source, fetched_at FROM nyfed_rates
--> statement-breakpoint
DROP TABLE nyfed_rates
--> statement-breakpoint
ALTER TABLE nyfed_rates_p12_new RENAME TO nyfed_rates
--> statement-breakpoint
CREATE UNIQUE INDEX nyfed_rates_type_date_source_idx ON nyfed_rates (rate_type, date, source)
--> statement-breakpoint
CREATE TABLE congress_ptr_filings_p12_new (
  doc_id TEXT PRIMARY KEY,
  chamber TEXT NOT NULL,
  member_name TEXT NOT NULL,
  state_district TEXT,
  filing_date TEXT,
  filing_year INTEGER,
  pdf_url TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (chamber IN ('house', 'senate'))
)
--> statement-breakpoint
INSERT INTO congress_ptr_filings_p12_new (doc_id, chamber, member_name, state_district, filing_date, filing_year, pdf_url, source, fetched_at)
SELECT doc_id, chamber, member_name, state_district, filing_date, filing_year, pdf_url, source, fetched_at FROM congress_ptr_filings
--> statement-breakpoint
DROP TABLE congress_ptr_filings
--> statement-breakpoint
ALTER TABLE congress_ptr_filings_p12_new RENAME TO congress_ptr_filings
--> statement-breakpoint
CREATE TABLE insider_transactions_p12_new (
  dedupe_key TEXT PRIMARY KEY,
  accession_number TEXT NOT NULL,
  symbol TEXT NOT NULL,
  issuer_cik TEXT NOT NULL,
  issuer_name TEXT,
  owner_name TEXT NOT NULL,
  owner_title TEXT,
  relationship TEXT,
  transaction_date TEXT NOT NULL,
  filed_date TEXT,
  code TEXT NOT NULL,
  acquired_disposed TEXT,
  shares REAL,
  price REAL,
  value_usd REAL,
  shares_owned_after REAL,
  direct_indirect TEXT,
  security_title TEXT,
  source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  CHECK (acquired_disposed IS NULL OR acquired_disposed IN ('A', 'D')),
  CHECK (direct_indirect IS NULL OR direct_indirect IN ('D', 'I'))
)
--> statement-breakpoint
INSERT INTO insider_transactions_p12_new (dedupe_key, accession_number, symbol, issuer_cik, issuer_name, owner_name, owner_title, relationship, transaction_date, filed_date, code, acquired_disposed, shares, price, value_usd, shares_owned_after, direct_indirect, security_title, source_url, fetched_at)
SELECT dedupe_key, accession_number, symbol, issuer_cik, issuer_name, owner_name, owner_title, relationship, transaction_date, filed_date, code, CASE WHEN acquired_disposed LIKE '%>A<%' THEN 'A' WHEN acquired_disposed LIKE '%>D<%' THEN 'D' ELSE acquired_disposed END, shares, price, value_usd, shares_owned_after, CASE WHEN direct_indirect LIKE '%>D<%' THEN 'D' WHEN direct_indirect LIKE '%>I<%' THEN 'I' ELSE direct_indirect END, security_title, source_url, fetched_at FROM insider_transactions
--> statement-breakpoint
DROP TABLE insider_transactions
--> statement-breakpoint
ALTER TABLE insider_transactions_p12_new RENAME TO insider_transactions
--> statement-breakpoint
CREATE INDEX insider_transactions_symbol_date_idx ON insider_transactions (symbol, transaction_date)
--> statement-breakpoint
CREATE UNIQUE INDEX concept_dict_identity_idx ON concept_dict (COALESCE(taxonomy, ''), concept, COALESCE(concept_label, ''), label_ko)
--> statement-breakpoint
CREATE UNIQUE INDEX filing_dict_identity_idx ON filing_dict (accession, COALESCE(form, ''), filed, COALESCE(source_url, ''))
--> statement-breakpoint
CREATE UNIQUE INDEX unit_dict_unit_idx ON unit_dict (unit)
