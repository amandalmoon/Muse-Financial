-- P0-4: unique keys that erased source/history.
-- price_history: (symbol, date) -> (symbol, date, source) so a Nasdaq
-- bar and a Yahoo/finance gap-fill bar for the same day coexist instead
-- of overwriting each other. Existing rows keep their stored source.
-- Reads go through price_history_canonical, which picks one bar per
-- (symbol, date) by source priority: nasdaq (official) > yahoo
-- (gap-fill OHLCV) > finance (gap-fill close only) > anything else,
-- then latest fetched_at, then source name for determinism.
DROP INDEX IF EXISTS price_history_symbol_date_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX price_history_symbol_date_source_idx
  ON price_history (symbol, date, source);
--> statement-breakpoint
CREATE VIEW price_history_canonical AS
SELECT p.symbol, p.date, p.open, p.high, p.low, p.close, p.volume,
       p.source, p.fetched_at
FROM price_history p
WHERE NOT EXISTS (
  SELECT 1 FROM price_history q
  WHERE q.symbol = p.symbol AND q.date = p.date
    AND (
      (CASE q.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                     WHEN 'finance' THEN 2 ELSE 3 END)
      <
      (CASE p.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                     WHEN 'finance' THEN 2 ELSE 3 END)
      OR (
        (CASE q.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                       WHEN 'finance' THEN 2 ELSE 3 END)
        =
        (CASE p.source WHEN 'nasdaq' THEN 0 WHEN 'yahoo' THEN 1
                       WHEN 'finance' THEN 2 ELSE 3 END)
        AND (q.fetched_at > p.fetched_at
             OR (q.fetched_at = p.fetched_at AND q.source < p.source))
      )
    )
);
--> statement-breakpoint
-- consensus_snapshots: as_of joins the key so estimate revisions are
-- kept as history instead of overwriting the previous consensus.
DROP INDEX IF EXISTS consensus_snapshots_unique_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX consensus_snapshots_unique_idx
  ON consensus_snapshots (symbol, period, source, as_of);
--> statement-breakpoint
-- option_chain_snapshots: fetched_at joins the key so each chain
-- snapshot is preserved (table currently empty; no free source yet).
DROP INDEX IF EXISTS option_chain_snapshots_unique_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX option_chain_snapshots_unique_idx
  ON option_chain_snapshots (symbol, expiry, source, fetched_at);
--> statement-breakpoint
-- Free official data: source joins each unique key so a second source
-- can never silently overwrite the official series. Each table still
-- has exactly one official collector; reads dedupe by natural key.
DROP INDEX IF EXISTS short_interest_symbol_date_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX short_interest_symbol_date_source_idx
  ON short_interest (symbol, settlement_date, source);
--> statement-breakpoint
DROP INDEX IF EXISTS short_volume_daily_symbol_date_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX short_volume_daily_symbol_date_source_idx
  ON short_volume_daily (symbol, date, source);
--> statement-breakpoint
DROP INDEX IF EXISTS cot_positions_date_market_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX cot_positions_date_market_source_idx
  ON cot_positions (report_date, market_code, source);
--> statement-breakpoint
DROP INDEX IF EXISTS vix_term_date_tenor_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX vix_term_date_tenor_source_idx
  ON vix_term_structure (date, tenor, source);
--> statement-breakpoint
DROP INDEX IF EXISTS energy_inventories_series_date_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX energy_inventories_series_date_source_idx
  ON energy_inventories (series_id, date, source);
--> statement-breakpoint
DROP INDEX IF EXISTS nyfed_rates_type_date_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX nyfed_rates_type_date_source_idx
  ON nyfed_rates (rate_type, date, source);
--> statement-breakpoint
-- soma_holdings keyed by as_of_date alone (PRIMARY KEY): rebuild with
-- (as_of_date, source) unique, preserving every row.
CREATE TABLE soma_holdings_p04 (
  as_of_date TEXT NOT NULL,
  total_usd REAL,
  bills_usd REAL,
  notes_bonds_usd REAL,
  tips_usd REAL,
  mbs_usd REAL,
  agencies_usd REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO soma_holdings_p04
  (as_of_date, total_usd, bills_usd, notes_bonds_usd, tips_usd, mbs_usd,
   agencies_usd, source, fetched_at)
SELECT as_of_date, total_usd, bills_usd, notes_bonds_usd, tips_usd,
       mbs_usd, agencies_usd, source, fetched_at
FROM soma_holdings;
--> statement-breakpoint
DROP TABLE soma_holdings;
--> statement-breakpoint
ALTER TABLE soma_holdings_p04 RENAME TO soma_holdings;
--> statement-breakpoint
CREATE UNIQUE INDEX soma_holdings_date_source_idx
  ON soma_holdings (as_of_date, source);
