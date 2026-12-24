-- P1-3: 재계산 스냅샷 캐시. 입력이 수집 시점에만 바뀌는 무거운 분석
-- (스크리너 전종목 지표, 시장 실무분석 breadth/factor)의 계산 결과를
-- 입력 지문(fingerprint)과 함께 보관한다. 지문이 같으면 재계산 없이
-- 스냅샷을 반환하고, 화면에는 계산 기준시점(computed_at)을 표기한다.
-- 기존 데이터는 건드리지 않는 신규 테이블이다.
CREATE TABLE analysis_snapshots (
  cache_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  computed_at INTEGER NOT NULL
);
