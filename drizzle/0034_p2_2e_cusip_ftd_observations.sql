-- P2-2e 13F CUSIP 연결 전환 (2026-12-24 설계 §4.3).
-- SEC FTD(재무 결제 실패) 공식 파일의 심볼·CUSIP 쌍을 관측 증거로
-- 누적한다. 관측 자체는 확정 연결이 아니며, 상호 최신 관측이
-- 1:1로 일치하고 현재 티커 구간과 맞을 때만 securities.cusip과
-- security_links(cusip_exact/confirmed), holdings.security_id를
-- 확정한다. 기존 행은 삭제·변경하지 않고, 이름 매칭 심볼
-- (institutional_holdings.symbol)도 보존한다.
CREATE TABLE cusip_symbol_observations (
  cusip TEXT NOT NULL CHECK (length(cusip) = 9),
  symbol TEXT NOT NULL CHECK (length(symbol) >= 1),
  source TEXT NOT NULL CHECK (source IN ('sec-ftd')),
  first_period TEXT NOT NULL,
  last_period TEXT NOT NULL CHECK (last_period >= first_period),
  file_count INTEGER NOT NULL CHECK (file_count >= 1),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (cusip, symbol, source)
);
--> statement-breakpoint
CREATE INDEX cusip_symbol_observations_symbol_idx
  ON cusip_symbol_observations (symbol);
--> statement-breakpoint
CREATE INDEX institutional_holdings_cusip_idx
  ON institutional_holdings (cusip);
