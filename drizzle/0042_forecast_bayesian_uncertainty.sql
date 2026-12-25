ALTER TABLE forecast_records ADD COLUMN naive_ci_low REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN naive_ci_high REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN pred_q10 REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN pred_q50 REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN pred_q90 REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN pred_prob_up REAL;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN pred_windows INTEGER;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN interval_hit INTEGER;
--> statement-breakpoint
ALTER TABLE forecast_records ADD COLUMN interval_score REAL;
