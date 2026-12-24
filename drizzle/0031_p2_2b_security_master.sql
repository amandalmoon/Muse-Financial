-- P2-2b 보안 마스터 (2026-12-24 설계 §4, P2-2a 측정 후 승인).
-- 티커 문자열 자연키 위에 내부 보안 ID를 얹는다. 기존 테이블 행은
-- 삭제·변경하지 않고, universe_members와 institutional_holdings에만
-- security_id 병행 컬럼을 추가한다. 대용량 테이블(price_history
-- 629만 행, company_financials 1,355만 행)은 P2-2a 권고대로 컬럼을
-- 넣지 않고 security_tickers 조인으로 해결한다(§9-1 결정).
-- 초기 발급은 마이그레이션 SQL이 아니라 syncSecurityMaster 액션이
-- 수행한다: 티커↔보안 ID 매핑을 코드에서 확정하고, 재실행해도
-- 중복 발급하지 않으며, 발급 건수를 보고할 수 있기 때문이다.
-- cusip/figi는 확인된 경우만 채운다. 이름 매칭 13F 심볼로 cusip을
-- 채우지 않으며, 그 연결은 security_links에 후보(candidate)로만 남긴다.
CREATE TABLE securities (
  security_id INTEGER PRIMARY KEY AUTOINCREMENT,
  cik TEXT,
  cusip TEXT,
  cusip_source TEXT,
  figi TEXT,
  figi_source TEXT,
  issuer_name TEXT NOT NULL,
  security_type TEXT CHECK (security_type IS NULL OR security_type IN ('common', 'adr', 'preferred', 'warrant', 'unit', 'right', 'note', 'fund')),
  status TEXT NOT NULL CHECK (status IN ('listed', 'delisted', 'unknown')),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX securities_cik_idx ON securities (cik);
--> statement-breakpoint
CREATE UNIQUE INDEX securities_cusip_idx ON securities (cusip) WHERE cusip IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX securities_figi_idx ON securities (figi) WHERE figi IS NOT NULL;
--> statement-breakpoint
CREATE TABLE security_tickers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  ticker TEXT NOT NULL,
  exchange TEXT,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE UNIQUE INDEX security_tickers_current_ticker_idx ON security_tickers (ticker) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX security_tickers_current_security_idx ON security_tickers (security_id) WHERE valid_to IS NULL;
--> statement-breakpoint
CREATE INDEX security_tickers_security_idx ON security_tickers (security_id);
--> statement-breakpoint
CREATE INDEX security_tickers_ticker_idx ON security_tickers (ticker);
--> statement-breakpoint
CREATE TABLE security_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  security_id INTEGER NOT NULL REFERENCES securities (security_id) ON DELETE RESTRICT,
  link_kind TEXT NOT NULL CHECK (link_kind IN ('universe_ticker', 'financials_cik', 'cusip_13f')),
  link_key TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('cik_exact', 'cusip_exact', 'name_match', 'ticker_exchange', 'manual')),
  confidence TEXT NOT NULL CHECK (confidence IN ('confirmed', 'candidate')),
  linked_at INTEGER NOT NULL,
  detail TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX security_links_identity_idx ON security_links (security_id, link_kind, link_key, method);
--> statement-breakpoint
CREATE INDEX security_links_kind_key_idx ON security_links (link_kind, link_key);
--> statement-breakpoint
ALTER TABLE universe_members ADD COLUMN security_id INTEGER REFERENCES securities (security_id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX universe_members_security_id_idx ON universe_members (security_id);
--> statement-breakpoint
ALTER TABLE institutional_holdings ADD COLUMN security_id INTEGER REFERENCES securities (security_id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX institutional_holdings_security_id_idx ON institutional_holdings (security_id);
