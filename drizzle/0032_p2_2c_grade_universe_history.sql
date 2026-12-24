-- P2-2c 등급·유니버스 이력 기록 시작 (2026-12-24 설계 §5.1·§5.5).
-- 과거를 소급 재구성하지 않는다: 기록 시작 시점의 현재 등급·구성을
-- 기준선(baseline)으로 남기고, 그 이전 구간은 "시점 정보 없음"이다.
-- grade_history는 확정(60일 거래대금 중앙값)과 임시(당일 거래대금)
-- 등급을 종류별로 구간(valid_from~valid_to, NULL이면 현재)으로 쌓고,
-- 값이 바뀐 종목만 새 행을 추가한다. universe_history는 편입/제외/
-- 등급변경/티커변경 사건을 기록한다. 기존 테이블 행은 건드리지 않는다.
CREATE TABLE grade_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  grade TEXT NOT NULL CHECK (grade IN ('core', 'extended', 'watch', 'excluded', 'unclassified')),
  grade_kind TEXT NOT NULL CHECK (grade_kind IN ('confirmed', 'provisional')),
  criteria_version TEXT NOT NULL,
  market_cap REAL,
  market_cap_source TEXT CHECK (market_cap_source IS NULL OR market_cap_source IN ('nasdaq', 'shares_x_price')),
  dollar_volume REAL,
  dollar_volume_kind TEXT CHECK (dollar_volume_kind IS NULL OR dollar_volume_kind IN ('median60', 'day')),
  grade_as_of TEXT,
  computed_at INTEGER NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  source TEXT NOT NULL CHECK (source IN ('baseline', 'list_refresh', 'recompute', 'manual')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE UNIQUE INDEX grade_history_current_idx ON grade_history (security_id, grade_kind) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE INDEX grade_history_security_idx ON grade_history (security_id, valid_from);
--> statement-breakpoint
CREATE INDEX grade_history_ticker_idx ON grade_history (ticker, valid_from);
--> statement-breakpoint
CREATE TABLE universe_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('baseline', 'added', 'removed', 'grade_change', 'ticker_change')),
  event_at INTEGER NOT NULL,
  prev_value TEXT,
  new_value TEXT,
  detail TEXT
);
--> statement-breakpoint
CREATE INDEX universe_history_security_idx ON universe_history (security_id, event_at);
--> statement-breakpoint
CREATE INDEX universe_history_event_idx ON universe_history (event, event_at);
