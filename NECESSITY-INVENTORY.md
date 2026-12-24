# Financial Monitor 필요성 인벤토리 (2026-12-21)

화면 14개·공개 액션 97개를 핵심 사용 / 동결 보존 / 일회성·설계 문서로
분류하고, 안전한 정리부터 적용한 기록이다. 연구 기록과 수집 인프라는
삭제하지 않는다.

## 화면 분류

### 핵심 사용 (메뉴 상단 그룹 유지)
- 읽기: 메인·시장 개요(home), 종합 연구 보고서(reports), 정치 및 정책(politics)
- 분석하기: 금융시장 분석(markets), 장기 경제지표 탐색(indicators),
  역사적 국면 비교(regimes), 기업 재무 분석(companies),
  분석 도구(terminal: 스크리너·포트폴리오·실무분석·비현실성 게이트),
  경제 일정(calendar)
- 관계 탐색: 경제 관계 탐색(connect)
- 더보기: 알림(alerts), 아카이브·뉴스 검색(archive),
  출처·설정·운영(sources: 운영·커버리지·빈티지·제공처 상태)

### 동결 보존 (아카이브 수준으로 강등, 데이터·기록 보존)
- Research·기관 연구 엔진(institute): institute/intelligence/agent/
  empirical 연구 층. 2026-12-17 동결 결정대로 기록을 보존하되
  분석하기 그룹에서 빼고 아카이브 화면 내부 진입점으로만 남겼다.
  화면·액션·테이블은 그대로이며 삭제한 기록은 없다.

### 일회성·설계 문서 (화면에서 제거, 이 문서로 이동)
- 4단계 최적화 구상 패널: 출처·설정·운영 화면에서 제거하고
  getSystemOptimization 액션도 함께 내렸다. 내용은 아래에 보존한다.

## 액션 분류 (97개 → 93개)

### 핵심 사용 (유지)
- 수집 인프라: ingest*(connector/calendar/congress/finnhub/news/vintages/
  coverageaudit/empiricalcompletion), runscheduled*(quotes/news/ops/
  releases), refresh*(provider/alldata/companyfinancials/filings),
  collect*(top500/fulluniverse/financialsbatch), runbackfill,
  runoperationjob, setoperationjobenabled
- 화면 조회: getdashboard, getnews(detail), getscreener, getoverlay,
  getportfolio, getyieldcredit, gettop500, getfulluniverse,
  getcompanyfinancials, getfinancialcoverage, getindicatorseries,
  gethistoricalstats/events, getregimecomparison, getanalysis,
  getcalendar, getbills, getpolicy, getalerts, getoperations,
  getcoverage, getdatacatalog, getsources, getstate, getvintages,
  getterminalstate/saveterminalstate, getpractitionerstock/market,
  watchlist·뉴스 상태·알림 설정 등 사용자 상태 액션
- 비현실성 게이트(plausibility.ts)는 스크리너·실무분석 안에 유지:
  격리 83·주의 42·정상 1,533 기준값 그대로.

### 동결 보존 (유지, 메뉴 노출만 강등)
- 연구 층 액션: institute/intelligence/agent/empirical/research 계열
  (가설·전망·경험·벤치마크·재생산 테스트 등). 기록 삭제 금지 원칙대로
  액션과 테이블을 모두 보존한다.

### 일회성 (제거)
- 정규화 마이그레이션 3개: runFinancialsNormalization,
  dropOldFinancialsAndVacuum, getFinancialsNormalizationStatus.
  2026-12-21 완료·검증·옛 테이블 삭제·VACUUM까지 끝난 일회성이라
  공개 목록에서 제거하고 마이그레이션 엔진 코드도 함께 걷어냈다.
  정규화 저장 층(loadFacts/insertFacts/상태 판독)과 사전 테이블
  (concept_dict 72행·filing_dict 195,310행·unit_dict 56행)은 유지한다.
- 최적화 진단 1개: getSystemOptimization (패널과 함께 제거).

## 정규화 마이그레이션 검증 기록 (보존 위치)

- DB `financials_normalization_state` 행의 detail_json: 검증 증거
  (oldRows=newRows=13,554,154, oldTickers=newTickers=5,416,
  불일치 티커 0, ESS/UDR/MCD/NEE/AAPL 샘플 count·sum·abs-sum 일치,
  verifiedAt 2026-12-21T01:23:22Z). 상태 테이블은 삭제하지 않았다.
- 설계 문서: ~/workspace/goals/financial-monitor/files/
  2026-12-21-normalization-migration-design.md (v2)
- 결과: 옛 테이블 삭제·VACUUM 완료, 논리 DB 8.71GB → 약 2.60GB,
  정규화 테이블 13,554,154행 유지, 스크리너 격리 83·주의 42 유지.

## 4단계 최적화 구상 (화면에서 이 문서로 이동)

핵심: 전체 상장 유니버스는 유지하되 종목·데이터셋·화면을 같은 강도로
다루지 않는다. 수집·유지보수·계산·LLM 사용을 등급·변화·실제 사용으로
차등하고, 화면은 재집계 대신 사전계산 스냅샷을 읽는다.

다섯 층:
- 수집: 초기 소급 큐와 유지보수 큐 분리, 등급·변화량·이벤트 차등,
  우선순위 점수·토큰 버킷·체크포인트·데드레터 큐.
- 저장: 원자료 보존 + 화면용 파생 스냅샷 분리, 사전 정규화(적용 완료),
  조회 패턴 인덱스, 로그 보존 기간, 데이터 버전 워터마크.
- 계산: 마감·수집 직후 한 번 계산해 저장, 입력 해시 캐시.
- 조회·화면: 바뀐 데이터셋만 무효화, 페이로드 상한, 표시 중 폴링.
- 지능·비용: 수집·계산은 결정적 코드, LLM은 검증·편집·연구 판단만.

이미 적용됨: 목록 조회 전수 스캔 제거(종목별 메타데이터), 일봉 기간
조회·병렬, 목록 수집 다중행 저장, 일봉 무응답 대기 단축, 검색
디바운스·캐시, 재무 테이블 사전 정규화와 VACUUM.

실행 순서: 4-1 계측과 기준선 → 4-2 증분 수집과 우선순위 큐 →
4-3 사전계산 스냅샷과 캐시 → 4-4 저장 정규화와 비용 상한.
미결정: 제외급 유지보수 주기, 로그 보존 기간, 예산 축소 시 중단 순서.
하지 않을 것: 유니버스 축소로 문제 회피, 결측을 추정값으로 채우기.

## 정리 전후

- 화면: 14개 → 14개 (상단 그룹 11개 → 10개, 동결 연구는 아카이브 내부 진입;
  최적화 패널은 화면이 아닌 섹션이라 섹션 1개 제거)
- 공개 액션: 97개 → 93개 (마이그레이션 3 + 최적화 진단 1 제거)
- 코드: 아래 제출 보고의 실측 줄 수 참조
