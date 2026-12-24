-- P2-2d 재무·컨센서스 시점 조회 경로 (2026-12-24 설계 §5.2·§5.3·§6).
-- 컨센서스 개정 스냅샷(P0-4)에 security_id 연결만 추가한다. 기존
-- 행은 삭제·변경하지 않고, 현재 티커 구간(security_tickers)이
-- 확정하는 종목만 채운다. 티커 구간이 없는 심볼은 null로 남겨
-- 확정 연결로 오인하지 않는다. 재무(company_financials)는
-- §9-1 결정대로 컬럼을 넣지 않고 공시일(filing_dict.filed) 기준
-- 조회 경로로 시점을 강제한다.
ALTER TABLE consensus_snapshots ADD COLUMN security_id INTEGER REFERENCES securities (security_id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX consensus_snapshots_security_id_idx ON consensus_snapshots (security_id);
--> statement-breakpoint
CREATE INDEX consensus_snapshots_symbol_as_of_idx ON consensus_snapshots (symbol, as_of);
--> statement-breakpoint
UPDATE consensus_snapshots
SET security_id = (
  SELECT st.security_id FROM security_tickers st
  WHERE st.ticker = consensus_snapshots.symbol AND st.valid_to IS NULL
)
WHERE security_id IS NULL;
