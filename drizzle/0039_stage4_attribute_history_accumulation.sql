-- 완결·심화 4단계 이력 누적 확대 (2026-12-24 계획 4단계).
-- 과거를 소급 재구성하지 않는다: 기록 시작 시점의 현재 값을 기준선으로
-- 남기고, 그 이전 구간은 "시점 정보 없음"이다. 등급·구성 이력(0032)과
-- 같은 diff 방식 구간 누적을 시가총액·발행주식수·지수 구성원·섹터/산업
-- 분류로 넓힌다. 기존 테이블 행은 건드리지 않는다.
-- shares_history: 발행주식수 구간 (값·개념·종류·기준일·공시일이 바뀔
-- 때만 새 행). market_cap_history: 시가총액은 가격 따라 매일 움직이므로
-- 구간이 아니라 관측일 단위 관측으로 쌓고 산출 방식(nasdaq 대
-- shares_x_price)을 함께 남긴다. index_membership_history: 지수 구성
-- 구간 (기준선 구간은 편입 시점이 아님). classification_history:
-- GICS(S&P 목록)와 Nasdaq 스크리너 분류를 taxonomy로 구분한 구간.
CREATE TABLE shares_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  shares_outstanding REAL NOT NULL CHECK (shares_outstanding > 0),
  shares_class TEXT,
  shares_concept TEXT,
  period_end TEXT,
  filed TEXT,
  source_url TEXT,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  source TEXT NOT NULL CHECK (source IN ('baseline', 'list_refresh', 'shares_collect', 'manual')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE UNIQUE INDEX shares_history_current_idx ON shares_history (security_id) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE INDEX shares_history_security_idx ON shares_history (security_id, valid_from);
--> statement-breakpoint
CREATE INDEX shares_history_ticker_idx ON shares_history (ticker, valid_from);
--> statement-breakpoint
CREATE TABLE market_cap_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  market_cap REAL NOT NULL CHECK (market_cap > 0),
  market_cap_source TEXT NOT NULL CHECK (market_cap_source IN ('nasdaq', 'shares_x_price')),
  shares_outstanding REAL,
  recorded_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX market_cap_history_security_date_idx ON market_cap_history (security_id, as_of_date);
--> statement-breakpoint
CREATE INDEX market_cap_history_date_idx ON market_cap_history (as_of_date);
--> statement-breakpoint
CREATE INDEX market_cap_history_ticker_idx ON market_cap_history (ticker, as_of_date);
--> statement-breakpoint
CREATE TABLE index_membership_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  index_name TEXT NOT NULL CHECK (index_name IN ('sp500')),
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  source TEXT NOT NULL CHECK (source IN ('baseline', 'list_refresh', 'manual')),
  detail TEXT,
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE UNIQUE INDEX index_membership_history_current_idx ON index_membership_history (security_id, index_name) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE INDEX index_membership_history_security_idx ON index_membership_history (security_id, valid_from);
--> statement-breakpoint
CREATE TABLE classification_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  taxonomy TEXT NOT NULL CHECK (taxonomy IN ('gics', 'nasdaq')),
  sector TEXT,
  industry TEXT,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  source TEXT NOT NULL CHECK (source IN ('baseline', 'list_refresh', 'manual')),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (sector IS NOT NULL OR industry IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX classification_history_current_idx ON classification_history (security_id, taxonomy) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE INDEX classification_history_security_idx ON classification_history (security_id, taxonomy, valid_from);
