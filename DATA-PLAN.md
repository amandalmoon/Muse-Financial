# Data Plan

## Context provenance
- `SEC EDGAR의 공개 REST API를 활용하여 Financial Intelligence Space의 실제 데이터 연동 기능을 시험해라.` (verbatim build request; AAPL·NVDA·MSFT 최근 공시를 실제 API로 가져와 저장·표시·수동 새로고침·재열람 유지까지 검증하는 것이 핵심 워크플로)
- `가상 데이터 사용 금지 / HTTP 응답 상태와 호출 시각 기록 / 호출 실패 및 데이터 갱신 실패 처리 / API 연결 성공과 Space 연동 성공을 구분하여 보고` (verbatim 검증 조건; 화면 상단에 API 연결 상태와 Space 저장 상태를 분리해 표시하고, 호출 기록 로그를 별도 표로 노출)
- `브라우저에서 직접 호출할 수 없다면 Muse 실행 환경에서 중계하는 방식을 검토` (verbatim; 서버 액션에서 fetch로 중계하는 구조 채택)
- `정기 작업 등록 … 은 별도 승인 전 수행하지 않는다` (verbatim; 백그라운드 갱신은 지원 여부만 조사해 화면에 명시하고 스케줄은 등록하지 않음)
- 공식 문서 https://www.sec.gov/search-filings/edgar-application-programming-interfaces (사용자 제공 URL, browser.open으로 열람): data.sec.gov REST API는 인증·API 키 불필요, 기업별 공시 이력은 `https://data.sec.gov/submissions/CIK##########.json` (10자리 CIK), 실시간 갱신, `data.sec.gov does not support CORS` 명시.
- Developer FAQ https://www.sec.gov/os/webmaster-faq#developers (공식 문서에서 링크로 도달): 최대 10 requests/second, User-Agent 헤더에 회사명+연락 이메일 선언 필수 (예: `Sample Company Name AdminContact@<domain>.com`), Accept-Encoding: gzip, deflate.

## Tested sources
### SEC EDGAR submissions API (data.sec.gov)
**Used by**: `refreshFilings`, `refreshOne` server actions (plain fetch, 서버 중계)
**Test command**: python3 urllib with declared User-Agent `Financial Intelligence Space (Muse personal research tool) contact@example.com`, Accept-Encoding gzip, 0.25s 간격 순차 호출
**Sample output**: AAPL CIK0000320193 → 200, 163883 bytes, name=Apple Inc., tickers=[AAPL], exchanges=[Nasdaq]; 최근 공시 Form 4 2026-12-10 accession 0001140361-26-047716 primaryDocument xslF345X06/form4.xml acceptanceDateTime 2026-12-10T23:30:25.000Z. NVDA CIK0001045810 → 200, NVIDIA CORP, Form 4 2026-12-11. MSFT CIK0000789019 → 200, MICROSOFT CORP, Form 4 2026-12-11. filings.recent는 columnar 배열(accessionNumber, filingDate, reportDate, acceptanceDateTime, form, items, primaryDocument, primaryDocDescription 등), 약 1000건.
**Processing**: 기업별 최신 120건만 구조화해 저장(폼 유형·제출일·보고기간·접수시각·설명·accession). 원문 링크는 `https://www.sec.gov/Archives/edgar/data/{cik정수}/{accession하이픈제거}/{primaryDocument}`, 공시 목록 링크는 같은 경로의 `{accession}-index.htm`으로 구성. 두 링크 모두 실호출 200 확인 (form4.xml text/html, index.htm text/html).

### SEC company_tickers.json (티커→CIK 검증)
**Used by**: 빌드 시점 검증 전용 (런타임 호출 없음; CIK는 검증된 값으로 고정)
**Test command**: GET https://www.sec.gov/files/company_tickers.json with declared User-Agent
**Sample output**: 200, 791148 bytes; AAPL cik_str=320193 Apple Inc., MSFT cik_str=789019 MICROSOFT CORP, NVDA cik_str=1045810 NVIDIA CORP.
**Processing**: AAPL=0000320193, NVDA=0001045810, MSFT=0000789019로 10자리 패딩해 사용.

### 실패 모드 실측
- 연락 이메일 형식 없는 User-Agent(`Financial Intelligence Space (Muse personal research; …)`)로 company_tickers.json 호출 → HTTP 403 Forbidden. 이메일 형식이 포함된 선언형 UA로는 200. 따라서 UA 선언이 필수이며, 연락 이메일은 설정값으로 저장해 사용자가 실제 연락처로 교체할 수 있게 한다(기본값 contact@example.com, 화면에 교체 안내 명시).
- data.sec.gov 응답에 `Access-Control-Allow-Origin: *`가 실제로 붙어 있었으나(공식 문서의 CORS 미지원 문구와 다름), 브라우저는 User-Agent 헤더를 설정할 수 없어 SEC가 요구하는 선언형 UA를 보낼 수 없다. 따라서 브라우저 직접 호출 대신 서버 액션 중계가 정답이며, 이 근거를 화면 검증 패널에 기록한다.

## Long-term data behavior
- **Refresh policy**: 수동 새로고침만. 정기 작업은 사용자 지시(별도 승인 전 등록 금지)에 따라 등록하지 않음. 백그라운드 갱신은 artifact action 스케줄(cron.add_artifact_action)로 기술적으로 가능함을 조사 결과로 화면에 명시. 최초 열람 시 저장 데이터가 전혀 없으면 1회 자동 호출하고, 이후 열람은 저장된 데이터를 그대로 표시해 유지 여부를 눈으로 확인할 수 있게 한다. post_submit_action으로 첫 데이터를 실제 API에서 채운다.
- **Growth**: 기업별 최신 120건으로 교체 저장(총 최대 360행). 호출 기록(fetch_logs)은 시도마다 1행씩 누적, 화면에는 최근 30건, 오래된 로그는 200건 초과 시 정리.
- **Ordering**: 공시는 acceptanceDateTime 내림차순(동률 시 filingDate), 로그는 called_at 내림차순.
- **Time semantics**: filingDate/reportDate는 SEC가 준 날짜 문자열 그대로(미국 동부 기준 공시일), acceptanceDateTime은 UTC ISO로 저장해 화면에서 한국 시간으로 변환 표시. 호출 시각은 서버 시각(UTC ISO)으로 기록해 한국 시간으로 표시.
- **Failure handling**: refreshEach로 기업별 독립 갱신 — 한 기업 호출이 실패하면 그 기업의 기존 저장 데이터는 유지되고 실패 사유가 상태줄과 호출 로그(HTTP 상태·오류)에 남으며, 나머지 기업은 정상 갱신된다. SEC 한도(10 req/s) 준수를 위해 요청 시작 간격 최소 200ms 스로틀을 건다.

## Rejected approaches
- **Tried**: 브라우저에서 data.sec.gov 직접 호출
  **Why rejected**: 공식 문서상 CORS 미지원이고, 실측상 ACAO 헤더는 있으나 브라우저가 User-Agent를 선언할 수 없어 SEC 자동화 정책(선언형 UA 필수, 미선언 시 403 실측)을 지킬 수 없음. 서버 액션 중계로 대체.
- **Tried**: 연락처 없는 설명형 User-Agent
  **Why rejected**: HTTP 403 실측. 이메일 형식을 포함한 선언형 UA + 사용자 교체 가능한 연락 이메일 설정으로 해결.
- **Tried**: 정기 백그라운드 갱신 등록
  **Why rejected**: 사용자가 별도 승인 전 정기 작업 등록을 금지. 지원 여부 조사 결과만 화면에 기록.

## 실제 서비스 확장 (2026-12-13 승인 구현)

### 추가 연동 제공처 (전부 서버 액션 중계, 제공처별 독립 수집·로그·실패 시 기존 데이터 유지)
- **BLS 공개 API v2** `https://api.bls.gov/publicAPI/v2/timeseries/data/` — 키 없이 POST 다중 시리즈 실측 HTTP 200 (CPI CUSR0000SA0 2026-11 = 337.196 등). CPI·근원 CPI·PPI·실업률·참가율·비농업 고용 수준·시간당 임금. M13(연평균)은 제외. 지수 수준과 전년동월비/전월비는 구분 표시(상승률은 지수에서 계산했다고 명시).
- **FRED CSV** `https://fred.stlouisfed.org/graph/fredgraph.csv?id=...` — 통합 시험에서는 키 없이 조회 성공했으나, 이번 빌드 샌드박스 셸에서는 타임아웃 실측. 서버 중계 경로에서 재검증하고, 실패 시 실패 상태와 사유를 그대로 표시하며 기존 데이터를 유지한다. 국채 수익률·스프레드·VIX·달러지수·원/달러·WTI·유동성·성장 지표.
- **Treasury FiscalData** `https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny` — 실측 200, 총 공공부채 2026-12-10 = $40,806,765,587,446.26.
- **Federal Register API** `https://www.federalregister.gov/api/v1/documents.json` — 실측 200. 행정명령·최종 규칙·규칙안·고시, 발효일·의견 마감일 보존.
- **Federal Reserve RSS** `https://www.federalreserve.gov/feeds/press_monetary.xml`, `press_all.xml` — 실측 200. FOMC 회의·의사록 일정은 `https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm` 원본 페이지 파싱 실측 확인.
- **시장 시세** `ctx.tool.finance_ticker` — 지수(^GSPC 등 후보 순차 시도)·업종 ETF·관심 종목, 일봉 이력 포함. 장 상태·기준 시각은 원본 표기 보존.
- **키 필요 제공처** Congress.gov / BEA / FRED 공식 API — 사용자가 출처·설정 탭에서 키를 입력하면 서버 settings에만 저장(화면·로그 비노출)하고 즉시 시험 호출. 키가 없으면 미연결로 표시.
- **뉴스 파이프라인** — `refreshNews`가 `ctx.agent.spawnTask`로 5단계(탐색→주장 단위 검증→중복 제거→한국어 편집→품질 감사) 작업을 시작하고, 결과는 `ingestNews`가 eventKey·제목 유사도로 중복 제거해 저장. 변경 이력은 news_updates에 보존. 검증 수준 5단계(PRIMARY_VERIFIED 등) 그대로 저장·표시.

### 갱신·안정성
- 제공처별 수동 새로고침 + 전체 새로고침, 동시 실행 방지(in-flight), 60초 캐시 창, 429/5xx/네트워크 오류 지수 백오프 재시도(1초·3초), 시도/성공 시각 분리, 오래된 데이터 표시, 모의 HTTP 500 장애 시험 버튼으로 화면 수준 검증.
- 정기 작업은 이번 승인에서도 제외되어 등록하지 않음.
- 최초 데이터는 post_submit_action `bootstrap`(전 제공처 수집 + 뉴스 수집 시작)으로 채움.

### FRED·BEA Secure Vault 커넥터 연동 (2026-12-13)
- 사용자가 FRED·BEA API 키를 발급받아 Muse Secure Vault에 `custom.fred`(api.stlouisfed.org, `api_key` 쿼리 파라미터)와 `custom.bea`(apps.bea.gov, `UserID` 쿼리 파라미터) 사용자 정의 커넥터로 각각 등록했다. 키는 Space 소스코드·DB·로그·프런트엔드에 저장·노출되지 않으며, 기존 DB 저장 키(`apikey_fred`/`apikey_bea`)는 마이그레이션 0004로 삭제했다. 키 교체·연결 해제는 Muse 커넥터 설정에서 한다.
- 수집 경로: 새로고침 액션이 에이전트 작업을 시작하고, 작업이 커넥터 헬퍼(`~/workspace/custom-connectors/custom.fred/bin/fred_observations.py`, `custom.bea/bin/bea_nipa.py`)를 실행한다. 헬퍼는 `hsurr:` 대리 토큰만 다루고 공식 호스트로만 인증 요청을 보내며 리다이렉트를 거부한다. 결과 JSON 파일은 `ingestConnectorData` 액션으로 돌아와 카탈로그 검증 후 저장되고, 제공처 로그·상태(시도/성공 시각, HTTP 상태, 실패 사유)에 기록된다. 실패 시 기존 데이터 유지.
- 특권(privileged) 핸들러에서 authd 소켓으로 직접 호출하는 경로는 실측 실패했다(핸들러 환경에 `/run/hatch/auth/authd.sock` 없음, ENOENT). 그래서 뉴스 파이프라인과 같은 에이전트 작업 경로를 채택했다.
- 실측 검증 (2026-12-13 KST): FRED 21개 시리즈 10,061건 관측 수집, DGS10 2026-12-10 = 4.93 (사용자 검증값과 일치), 저장 6,656건. BEA NIPA T10101(Q)·T20804(M)·T20600(M) 4,767행 수집, 저장 386건. 표/행 매핑은 실호출로 확인: T10101 실질 GDP 증가율(1행)·PCE 증가율(2행), T20804 PCE 가격지수(1행)·근원 PCE(25행), T20600 개인소득(1행)·가처분소득(27행)·PCE(29행)·저축률(35행). 2026Q3 실질 GDP 성장률 4.3%.
- 화면: FRED 금리·스프레드는 Markets(채권·국채금리, 외환·원자재)·Risk(신용시장, 수익률곡선, 변동성·유동성)에, BEA GDP·PCE·개인소득·소비·저축률은 Economy(물가, 성장·소비·생산, 소득·저축)에 실제 데이터로 표시된다. 출처·설정 탭은 두 제공처를 "커넥터 연결됨"으로 표시한다.
- FRED CSV 경로는 제거했다(실행 환경에서 타임아웃 실측, 공식 API로 대체). Congress.gov만 기존 DB 키 입력 방식을 유지한다.

### 금융 데이터 분석 및 뉴스 통합 (2026-12-13)
- **카탈로그 확장**: FRED에 국채 만기별 수익률(DGS3MO·DGS1·DGS5·DGS7·DGS20), 실질금리(DFII10), 기대인플레이션(T10YIE), 10년-3개월 금리차(T10Y3M), 금융스트레스(STLFSI4)를 추가해 총 30개 시리즈. BEA에 NIPA 표 1.1.2(T10102) GDP 성장 기여도 8개(소비·투자·설비·지식재산·주거·재고·순수출·정부, 행 2·7·11·12·13·14·15·22)를 추가해 총 16개 시리즈. 커넥터 헬퍼(custom.bea/bin/bea_nipa.py)에 T10102를, custom.fred 헬퍼에 realtime_start(발표/vintage일) 보존을 반영했다.
- **보존 범위**: 5년 차트를 위해 FRED 수집 시작을 6년 전으로, BEA를 최근 7개 연도로, BLS를 최근 7개 연도로, Treasury를 1,500건으로, 시세 일봉을 6년으로 확대하고 저장 상한(일별 1,600·주간 420·월간 300·분기 200)을 올렸다.
- **데이터 품질**: `getDataCatalog`가 시리즈별 의미·단위·빈도·계절조정·연율 여부·최초/최종 관측·발표일 기록 비율·수집 시각·결측 간격·중복·수정치·공식 출처를 저장 행에서 계산한다. 같은 기간에 서로 다른 값이 중복 수집되면 저장을 거부한다. BEA 연간 행은 빈도 지정 호출과 기간 형식 필터로 제외되며 그 건수를 화면에 표시한다.
- **분석 계산**: `getAnalysis`가 저장 관측값만으로 GDP 기여도 합 검증, 개인소득·소비 전월비와 3개월 연율(((x_t/x_{t-3})^4−1)×100), PCE/근원 PCE 전년동월비와 3개월 연율, 명목=실질+기대인플레이션 항등식 차이, 전 만기 공통일 수익률곡선(1개월·1년 전 비교), 신용 스프레드 1개월 변화와 이력 백분위, 유동성·스트레스 구성요소를 계산하고 계산식을 함께 반환한다. 임의 합성지수나 추정값은 만들지 않는다.
- **뉴스-데이터 연결**: 뉴스 수집 작업에 Space 저장 공식 지표 최신값 스냅샷을 전달해 기사 수치와 대조한 `dataCheck`를 저장하고, 상세 화면에 관련 지표 차트와 관련 SEC 공시(AAPL·NVDA·MSFT 언급 기준)를 연결한다. 불일치는 CONFLICT로 표시하도록 지침에 명시했다.
- **추가 API 조사 (2026-12-13 공식 페이지 확인)**: Congress.gov API v3 무료 키·시간당 5,000회 (https://github.com/LibraryOfCongress/api.congress.gov/blob/main/README.md). Twelve Data Basic 무료 분당 8·일 800크레딧, 미국 주식·ETF 실시간 표기, 내부 비표시 제한 (https://twelvedata.com/pricing). Finnhub 무료 분당 60회·개인용 (https://finnhub.io/pricing). Massive 무료 EOD·분당 5회, SPX·DJI·RUT 등 유명 지수는 유료 Indices (https://massive.com/indices). Alpha Vantage 무료 일 25회, 실시간·15분 지연은 프리미엄 (https://www.alphavantage.co/premium/). 현재 지수는 Muse finance 채널의 ETF 대리지표(SPY·QQQ·IWM)와 업종 ETF로 확보하고 라벨에 명시한다. 새 주식 API 키는 Secure Vault 커넥터 절차로만 도입한다.
- **Congress.gov 보안 개선**: 키를 쿼리 파라미터 대신 X-Api-Key 헤더로 전송해 URL·로그 노출을 없앴고, 최신 조치 문구에서 입법 단계(발의·위원회·본회의 통과·법률 발효)를 구분해 표시한다.

### V1.0 운영 준비 (2026-12-13)
- **Congress.gov 커넥터 전환**: 사용자가 발급한 키가 Secure Vault `custom.congress-gov`(api.congress.gov, X-Api-Key 헤더, User-Agent 필수 — 없으면 403 실측)에 등록·실호출 검증됨. Space 내 DB 키 입력 폼과 `apikey_congress` 설정을 제거(마이그레이션 0006)하고 FRED/BEA와 같은 에이전트 작업+헬퍼(`congress_bills.py`, 6-way 병렬 약 15초, 호출 약 130회/회) 경로로 전환. 법안 30건 상세(발의자·발의일·위원회·정책 분야·공동발의 수·전체 입법 활동)와 위원회 청문회 40건 수집, 단계는 전체 활동 이력에서 발의/위원회/하원 통과/상원 통과/양원 통과/대통령 송부/서명/법률 발효/거부권으로 판정. Federal Register·정치 뉴스 연결은 법안 번호·제목 키워드 매칭.
- **시세 제공처 선정**: Finnhub(무료 분당 60회, 실시간 미국 주식, 실적 캘린더 포함, 개인용 라이선스)를 1순위 후보로, Twelve Data(무료 실시간이나 내부 비표시 제한), Massive(실제 지수 이력은 유료 Indices), Alpha Vantage(일 25회 부족)를 비교해 출처·설정에 기록. 현재 기본 경로는 Muse finance ETF 대리지표(SPY·QQQ·IWM·업종 11종, DIA는 종목 매칭 실패 사유와 함께 빈 카드) + FRED(VIX·금리·환율·WTI). 새 키 발급·커넥터 등록은 사용자 승인 사항.
- **캘린더**: BEA 일정 페이지, Census list-view, EIA 주간 석유 일정(표준 수요일 10:30 ET + 공식 휴일 예외표), TreasuryDirect announced 입찰 API, 연준 FOMC 달력, Federal Register 의견 마감, Congress 청문회를 서버 수집(실측 258건). BLS 일정 페이지는 이 실행 환경에서 403 차단 실측이라 에이전트 작업이 bls.gov 공식 페이지를 확인해 수집하고, 실적 일정은 기업 IR 확정 공지 기준으로 같은 경로 수집(미확정은 표시). FRED release/dates(릴리스 10종)로 발표일 보완. 동부시간 원본 저장 + DST 반영 UTC 변환 + 한국 시간 병기, 일정 변경 시 이전 날짜 보존, 예상치는 검증된 제공처가 없어 미제공 명시, 실제치/이전치는 저장 시리즈에서 연결.
- **ALFRED 빈티지**: `fred_vintages.py --mode vintages`(output_type=1 실시간 구간)로 수정 시리즈 10종(GDPC1·INDPRO·RSAFS·HOUST·M2SL·UMCSENT·ICSA·WALCL·NFCI·STLFSI4)의 최초 발표값~최신 수정값 이력 저장. 실측 GDPC1 2026Q3 최초 24,611.077(2026-10-29) → 수정 24,665.201(2026-11-25). 뉴스 상세에서 기사 시점 값과 최신 수정값을 구분 표시하고, 확보 못 하면 그 사실을 명시.
- **뉴스 품질**: 수집 지침에 빈티지 구분, 정치 중립성 감사(반대 측 공식 반응 포함 여부), whatChanged/whyItMatters 필수 점검 추가. 스킬 5종 지침을 읽는 에이전트 작업 경로 유지.
- **자동 갱신 계획**: 출처·설정에 작업별 제안 주기·예상 호출량·인증 접근 경로 표를 게시. 단순 수집은 Python 헬퍼/서버, LLM은 뉴스·일정 확인에만. 정기 작업은 승인 전 미등록.
- **인수 시험**: `getAcceptance`가 저장 데이터에서 라이브 점검(뉴스·시세·법안 단계·공시·캘린더·빈티지·사용자 상태·제공처 성공 기록)을 계산해 출처·설정에 표시.

### Finnhub 시세·실적 캘린더 연결 (2026-12-13)
- 사용자가 발급한 Finnhub 무료 키가 Secure Vault `custom.finnhub`(finnhub.io, `token` 쿼리 파라미터)에 등록되고 실호출 검증됨: SPY 705.29 +0.25%, QQQ 640.57 +1.26%, DIA 490.21 -0.28%, IWM 263.25 -0.33% (2026-12-11 종가 기준, t=1797022800). 키는 Space 소스코드·DB·로그·프런트엔드에 저장·노출되지 않으며, 로그의 token 파라미터는 마스킹한다.
- 수집 경로: 새로고침 액션이 에이전트 작업을 시작하고, 작업이 커넥터 헬퍼(`~/workspace/custom-connectors/custom.finnhub/bin/finnhub_market.py`)를 실행한다. 헬퍼는 `hsurr:` 대리 토큰만 다루고 finnhub.io로만 인증 요청을 보내며 리다이렉트를 거부한다. 결과 JSON은 `ingestFinnhubData` 액션으로 돌아와 종목 카탈로그·가격 범위 검증 후 저장되고, 제공처 로그·상태에 기록된다. 실패 시 기존 데이터 유지.
- 엔드포인트 실측 (2026-12-13 KST, 전부 HTTP 200): `/api/v1/quote`(c·d·dp·h·l·o·pc·t), `/api/v1/stock/market-status?exchange=US`(isOpen·session·holiday), `/api/v1/calendar/earnings`(symbol·date·hour bmo/amc·quarter·year·epsEstimate·revenueEstimate). 시장 전체 실적 조회는 약 1,500행 상한이 있어 추적 종목(AAPL·NVDA·MSFT·관심 종목)은 종목별 조회(150일), 시장 전체는 향후 14일만 수집한다. 실측: 시세 24종목 전부 성공, 실적 125건 수집. MSFT 2027-01-26 EPS 예상 4.9621, AAPL 2027-01-27 EPS 예상 2.9581, NVDA 2027-02-23 장후 EPS 예상 2.9375.
- 표시 구분: SPY·QQQ·DIA·IWM은 지수 수준이 아닌 추종 ETF 가격임을 라벨("S&P 500 추종 ETF (SPY)" 등)과 Markets 설명에 명시한다. DIA 빈 카드는 Finnhub 실제 값으로 채워진다. 현재가·전일 대비·당일 고저·장 상태는 Finnhub, 일봉 이력(차트·기간 수익률)은 Muse finance 채널이 담당하며 서로 덮어쓰지 않는다(quotes.source로 출처 기록). 실적 일정은 벤더 일정이라 IR 확정 전 미확정으로 표시하고 EPS 예상은 Finnhub 비GAAP 컨센서스로 라벨링한다. IR 확정 일정과 같은 id(earnings:<티커>:<날짜>)를 써서 중복 없이 교체된다.
- 뉴스 품질: 수집 실행마다 news_runs에 신규·갱신(중복 통합)·제외(출처 링크 없음) 건수와 검증 수준 분포를 기록해 홈·출처·인수 시험에 표시한다. 수집 지침에 반복 보도 제외, 분야 균형 점검, runNote의 제외 사유·탐색 공백 기록을 추가했다.

### Editorial Financial Terminal 디자인 개편 (2026-12-13)
- 데이터 수집·API·뉴스 파이프라인·사용자 상태는 변경 없이 UI만 전면 개편. 디자인 토큰: Paper #F5F3EE, Ink #192B32, Bronze #856844, Terminal #111820, Positive #398573(상승), Negative #B75955(하락). 상승·하락은 색상 외에 ▲▼와 부호를 항상 병기.
- 폰트: Pretendard Variable(jsDelivr), Noto Serif KR(헤드라인), IBM Plex Mono/Sans(금융 수치, tabular numbers). 폰트 CDN 접근 불가 시 시스템 폰트로 대체.
- Home: 터미널 스트립(추종 ETF 4종) + 리드 기사/보조 기사/우측 레일(변동 폭·정책 이벤트) 편집 레이아웃, 핵심 지표, 다가오는 경제·실적 일정(getCalendar), 분야별 최신 뉴스(상단 기사와 중복 제외).
- Markets: 지수 추종 ETF 터미널 스트립, 업종 ETF 히트맵(농도=등락률 절대값), 기간 수익률 표 유지. 실제 지수와 ETF 대리지표 구분 문구 유지.
- 라이트=종이 질감 편집 디자인, 다크=터미널 화면. 카드·둥근 모서리·그림자 제거, 헤어라인 구분선과 각진 셀 중심.

### UI/UX 정밀 개선 (2026-12-13)
- **GDP 기여도 차이 원인 확정**: BEA 커넥터 헬퍼로 NIPA 표 1.1.2(T10102) 2026Q3 원자료를 다시 확인했다. 민간 국내투자 총계는 7행 3.74%p이고, 세부 항목은 비주거 구조물 10행 0.27%p, 설비 11행 1.21%p, 지식재산생산물 12행 0.75%p, 주거 13행 -0.13%p, 재고 변화 14행 1.64%p로 합계가 정확히 3.74%p다. 기존 화면의 0.27%p 차이는 반올림이 아니라 구조물 시리즈 누락이었다. `GDP_CONTRIB_STRUCTURES_Q`를 카탈로그와 BEA 행 매핑에 추가했고, 분석은 성장률과 같은 분기의 값만 대조하며 세부 합계·총계·차이를 그대로 반환한다. 기존 저장 데이터에 구조물이 없으면 합계를 만들지 않고 BEA 새로고침 필요 상태를 표시한다.
- **차트 정확성**: 시계열은 실제 관측점을 점으로 표시하고 직선 연결이 보간값이 아님을 명시하며 결측에서 끊는다. 오른쪽 끝 날짜가 잘리지 않도록 축 여백과 시작·끝 라벨 보존을 적용했다. 수익률곡선은 만기 로그축과 전 만기 공통 관측일(최신·약 1개월 전·약 1년 전 실제 날짜)을 표시한다. 신용 스프레드 백분위는 시리즈별 표본 기간·일별 관측 수·현재값 이하 비율 공식을 함께 반환한다. T10YIE는 공통 관측일에서 비교하되 엄밀한 항등식으로 단정하지 않는다.
- **정보 구조**: 서비스명을 Financial Monitor로 표시하고 갱신 작업은 헤더의 데이터 갱신 메뉴로 이동했다. Home은 리드 위계·접을 수 있는 수집 상태·관련 실제 데이터 미니 차트(핵심 근거와 배경 참고 구분)를 적용했다. Markets는 ETF 선택 상태, 실제 데이터 범위, SPY·QQQ·DIA·IWM 상대 수익률(DIA 이력 없음은 빈 값 유지), 동일 면적 히트맵 범례를 제공한다. Politics는 행정부·의회·사법부·국제정세, Calendar는 날짜 그룹과 주요·관심 기업·전체 및 7·30·60일 필터, Archive는 압축 목록·기사형과 갱신·사건·최초 게시 정렬 기준을 제공한다. Sources는 상태 표와 세부 정보 펼치기, 개발자 도구 분리, 집계 범위 표기를 적용했다.
- **모바일·접근성**: 한국어 제목은 어절 단위 줄바꿈을 우선하고 날짜·수치·단위는 분리되지 않게 했다. 메타데이터 대비를 높이고 고정폭 글꼴은 금융 수치와 식별자에 제한했다. 모바일 ETF 스트립은 가격·등락률 우선으로 줄이고 당일 범위·전일 종가는 선택 상세에 표시한다. 터치 영역과 뉴스 상세 고정 상단바·내부 스크롤을 보강했다.

### 조건부 운영 승인 — 자동 갱신·시범 운영 (2026-12-13)
- **등록된 정기 일정 5개** (silent artifact action): `fm-quotes-5m`(5분 간격 확인, 미국 정규장 중에만 Finnhub 시세 수집 + 마감 직후 최종 수집·일봉 이력·마감 뉴스), `fm-news-hourly`(1시간 간격 확인, 장중 1시간·장외 3시간·휴장일 4시간 게이트 + 24시간 18회 상한), `fm-ops-30m`(연준 RSS 30분, 정치·입법 2시간, 캘린더·품질 감사 하루 1회, SEC 평일 30분 게이트), `fm-releases-15m`(FRED 하루 최대 2회 동부 09:00·17:00 이후, BEA·BLS 공식 발표 일정 기반 수집, 주요 발표 후 별도 뉴스), `fm-weekly-sun`(일요일 18:00 KST 주간 종합 분석).
- **게이트·안전장치**: 동부시간·서머타임·NYSE 휴장일(공휴일 규칙·Good Friday·대체휴일)·조기 폐장(7/3·추수감사절 다음날·12/24 13:00)을 서버에서 판정한다. 작업별 활성화/일시 중지, 중복 실행 방지(실행 중 run + 시간 초과 시 실패로 마감), 연속 실패 지수 백오프(15분~4시간)와 5회 연속 실패 시 자동 일시 중지, 수동·자동 실행을 같은 operation_runs와 provider_logs에 기록해 호출량을 통합 관리한다. 실패 시 기존 정상 데이터는 유지되고 마지막 성공 시각과 데이터 관측 기준을 구분해 표시한다.
- **SEC**: 실제 연락 이메일이 저장되기 전까지 자동 갱신 비활성화. 이메일 저장 시 평일 30분 게이트가 활성화된다. 샌드박스 검증 시점에는 연락 이메일이 이미 입력된 상태였다.
- **뉴스 원칙**: 정기 실행만으로 기사를 만들지 않는다. 수집 지침에 새 사실이 없으면 events 빈 배열로 ingestNews를 호출해 실행 기록만 남기도록 했고, ingestNews는 빈 배열을 허용해 신규 0건으로 기록한다. 검증 수준 5단계와 중복 제거·변경 이력은 기존 파이프라인 유지.
- **모니터링**: Sources & Settings 상단에 운영 패널(시범 운영 경과, 작업별 등록 일정·최근/다음 실행·성공률·신규/갱신 건수·최근 오류·일시 중지/재개/지금 실행, 제공처별 호출량 24시간/7일과 최신성, 에이전트 작업 시작 횟수, 품질 평가표, 감사 점검, 최근 실행 기록, 주간 분석)을 실제 실행 기록으로 표시한다. Muse 사용량 자체는 확인할 수 없어 임의 계산하지 않고 그 사실을 명시한다.
- **품질 평가**: 출처 링크율·중복 추정·GDP 항등식·인증정보 마스킹·자동 성공률·발표 반영 지연을 저장 기록으로 계산하고, 표본 부족/측정 불가(뉴스 포착률의 독립 비교 기준 없음, 결제 내역 확인 불가)는 충족으로 표시하지 않는다.
- **사전 검증 (샌드박스, 2026-12-13 KST)**: 주말 게이트로 시세 건너뜀, FRED·Congress·Finnhub·캘린더 커넥터 수집이 에이전트 작업 경유로 실제 데이터 반영(FRED 관측 30,292건, 법안 30건, 시세 24종목+실적 65건, 일정 11+11건), 연준 RSS·품질 감사 코드 실행 성공, 중복 실행 건너뜀, 일시 중지/재개, 주간 스냅샷+서술 분석 저장까지 확인했다. Space를 닫은 상태의 실행은 cron artifact action이 담당하며, 첫 정기 실행 결과는 운영 패널 실행 기록으로 확인한다. 코드 기반 작업(RSS·BLS·캘린더·감사)은 LLM 없이 실행되고, 커넥터 작업은 Python 헬퍼를 실행하는 에이전트 작업 1회를 사용한다.
- 유료 결제·신규 외부 계정·외부 공개·데이터 영구 삭제는 수행하지 않았다.

### V1.1 장기 데이터 확장 (2026-12-13)
- **전수 감사 결과 (부족 원인 구분)**: FRED는 요청 기간 6년 + 저장 상한(일별 1,600건)이 원인, BEA·BLS는 최근 7년 요청이 원인, Treasury는 page[size]=1,500이 원인, 시세 일봉은 finance 채널 6년 창이 원인, SEC는 최근 120건 개수 제한이 원인이었다. ICE BofA 스프레드(BAMLH0A0HYM2·BAMLC0A0CM)는 FRED에서 최근 약 3년만 공개되는 제공처 라이선스 제한, SP500·DJIA는 S&P DJI 라이선스로 2016년 이후만 공개되는 제공처 제한이다.
- **카탈로그 확장**: FRED 33개 추가(CPI·근원 CPI·PCE·근원 PCE 가격지수, PAYEMS·UNRATE·CIVPART, TCU, 케이스-실러·PERMIT, FEDFUNDS, DFII5·DFII30, T5YIE·T5YIFR, DAAA·DBAA, SP500·DJIA·NASDAQCOM 지수 수준, USREC, 명목 GDP·기업이익 CP, PSAVERT·DSPIC96·PCEC96, M1SL·RRPONTSYD·WRESBAL, DEXUSEU·DEXCHUS, 브렌트·구리). 금(GOLDAMGBD228NLBM)은 FRED에서 제거돼 HTTP 400 실측으로 제외. BLS JOLTS 구인·이직(JTS000000000000000JOL/QUL, 실호출 검증). BEA 추가 시리즈는 실호출 lineDescription으로 행 검증(T10101 7·16·19·22·27행, T10102 16·19행, 연간 GDP·PCE 성장률).
- **소급 수집 구조**: 일상 갱신(최근 구간 upsert)과 분리된 `runBackfill`이 구간별 체크포인트(backfill_jobs)로 진행·재개된다. FRED는 최초 관측일부터(1900-01-01 요청) 일별 3개·기타 12개 시리즈 단위 구간으로, BEA는 1929년부터 10년 구간으로 커넥터 에이전트 작업이 수집한다. BLS는 미등록 API 제한(요청당 10년)에 맞춰 1913년부터 10년 구간 서버 수집, Treasury는 page[size]=10,000 페이지네이션으로 1993년 이후 전체(실측 8,452건).
- **주식·ETF 일봉**: Stooq는 봇 차단 실측, Finnhub 캔들은 유료, finance 채널은 종가·제한 기간이라 Nasdaq 공식 API(api.nasdaq.com)를 채택했다. 무료 범위는 최근 10년(DIA 2,514건, 2016-12-12~)으로 상장 이후 전체는 제공되지 않으며 그 제한을 화면에 명시한다. OHLCV를 price_history에 저장하고 배당 조정가·총수익률·배당/분할 이벤트는 미제공으로 라벨링해 합성하지 않는다. 지수 수준은 FRED SP500·DJIA·NASDAQCOM으로 ETF 대리지표와 분리 저장한다.
- **SEC**: 공시는 개수 제한을 없애고 최근 10년 기간 기반으로 submissions 추가 파일까지 수집하며 삭제 후 재삽입이 아닌 upsert로 보존한다. Company Facts XBRL 재무 사실(개념 19종, 수정 공시 별도 보존)을 company_financials에 저장하고 마진·부채비율·ROE·ROA를 계산식과 함께 표시한다. 실제 연락 이메일이 적용된 상태에서만 자동 수집을 실행한다.
- **빈티지**: ALFRED 대상을 18개 시리즈로 확장하고 1990년부터 소급 수집한다. 최초 발표값·수정값·최신값 구분은 기존 구조 유지.
- **역사 사건·국면·통계**: 2000년 이후 사건은 1차 출처 URL을 확인한 에이전트 작업이 ingestHistoricalEvents로 저장한다. 국면 비교(닷컴·금융위기·저금리·코로나·인플레이션 긴축)는 저장 관측 평균과 표본 수, 선정 근거를 표시하고 결측을 채우지 않는다. 역사 통계(평균·중앙값·백분위·Z-score·이동평균·변동성·최대 낙폭·기간 수익률·시점 비교·상관계수)는 전체 저장 이력으로 계산하고 표본 범위와 계산식을 함께 반환한다.
- **성능**: 대시보드·분석 조회는 시리즈별 최근 관측만 윈도우 쿼리로 읽고, 긴 차트 전송은 표시용 축약을 명시한다. 원자료는 삭제하지 않는다.
- **주간 보고서**: 스냅샷에 historicalContext(장기 평균·백분위·전주/전월/전년 변화·표본 범위·계산 방법)를 추가했다.
- 유료 결제·신규 외부 계정·외부 공개·데이터 영구 삭제·기존 정기 작업 주기 변경은 수행하지 않았다. Nasdaq 일봉은 마감 최종 수집에 일상 갱신으로 편입했다(주기 변경이 아닌 기존 마감 작업 내 추가).

### V1.1 검증 결과 (2026-12-13, 샌드박스 실수집)
- 지표 관측 375,887건(99개 시리즈), 가격 이력 59,807건(24종목, DIA 2016-12-12~2026-12-11 2,514건), SEC 공시 3,896건(10년), 기업 재무 사실 7,509건, 빈티지 368,830건, 역사적 사건 40건, 커버리지 감사 123행.
- DGS10 1962-01-02부터 16,220건, BEA 분기 1947년부터 318건, 연간 성장률 1930년부터 96건(연간 수준 1929년은 성장률 계산 기준), BLS 실업률 1948년부터.
- 제한: Nasdaq 무료 일봉 최근 10년 상한, 배당 조정·총수익률·배당/분할 이벤트 미제공; ICE BofA 스프레드 FRED 약 3년; SP500/DJIA FRED 2016년 이후; BEA/BLS는 시리즈 최초일 메타데이터 미제공으로 커버리지 % 산정 불가(전체 범위 요청 결과로 갈음); 금 가격 시리즈 FRED에서 제거됨.
- 제출 후 post_submit_action runBackfill(scope=all)이 실제 저장소에서 동일 소급 수집을 1회 실행한다. 기존 정기 작업 주기 변경 없음.

### V1.2 재무 데이터 정합성·장기 분석 고도화 (2026-12-13)
- **XBRL 오류 원인 확정 (코드+원자료)**: ① NVDA는 총매출 태깅 개념을 `RevenueFromContractWithCustomerExcludingAssessedTax`(2022-01-30 종료)에서 `Revenues`로 전환했는데 화면이 원개념을 별도 행으로 나열해 "매출" 행이 2022년에서 멈춘 것처럼 보였다. ② `company_financials` 유일 키에 `period_start`가 없어 같은 기간말·같은 공시의 연간/개별 분기/연초 누적 사실이 서로 덮어썼다(예: NVDA 2017-01-29 연간 6,910백만 달러가 Q4 2,173백만으로, AAPL 2026-06-27 분기 109,417백만 달러가 YTD 364,357백만으로 오염). 마이그레이션 0010으로 `period_start_key`를 유일 키에 넣고 taxonomy·개념 라벨·원문 링크를 보존하도록 했다. 덮어써진 사실은 기존 행에서 복원할 수 없어 재수집이 필요하다.
- **정규화 구조 (특정 기업 예외·최신 개념 무조건 선택 금지)**: 정규 지표 19종(매출·매출원가·매출총이익·영업이익·순이익·희석 EPS·연구개발비·총자산·총부채·자본·현금·장기차입금 비유동/총계·영업현금흐름·자본적 지출 유형자산/생산자산·주식보상·유통주식·희석 주식수)마다 후보 개념과 의미 관계(exact/near/broader/narrower)를 선언한다. exact/near만 병합하고 near는 겹치는 기간 수치가 0.5% 이내로 일치할 때만 연결한다. broader/narrower(상품 매출만, 비지배지분 포함 이익·자본, 단기투자 포함 현금, 상품 원가만 등)는 수집·감사하되 병합하지 않는다. 기간 종류(연간/개별 분기/YTD 누적/기준일 잔액)는 시작·종료일로 판정하고, 회계연도·달력 프레임·제출일을 분리 보존한다. 단위·통화가 기대 단위와 다르면 제외하고 감사에 센다. 대표값 출처는 10-K/10-Q를 DEF 14A·8-K보다 우선하고, 원래 발표값과 다르면 수정 공시로 표시한다. 후보 수치가 충돌하면 자동 병합하지 않고 선언된 의미 우선순위 대표값+충돌 경고를 표시한다(예: MSFT ASC 606 이전 SalesRevenueNet 85,320 vs 계약매출 91,154백만 달러). Company Facts는 연결(기업 전체) 사실만 제공해 사업부 수치는 포함되지 않으며 총계에 섞지 않는다.
- **원문 대조 검증**: NVIDIA FY2026 10-K(https://www.sec.gov/Archives/edgar/data/1045810/000104581026000021/nvda-20260125.htm) 매출 FY2024 60,922 / FY2025 130,497 / FY2026 215,938백만 달러와 정규화 결과가 정확히 일치함을 확인했다(하드코딩 없음). 2026-12-09 제출 10-Q(기간말 2026-10-25) 개별 분기 매출 115,844, YTD 293,681백만 달러도 원문과 일치한다. AAPL 매출원가(CostOfGoodsAndServicesSold)·MSFT 매출원가 최신화, NVDA 생산자산 자본적 지출(연간 6,042백만 달러, 유형자산만인 지표와 분리)을 확인했다. 최신 10-K/10-Q 보고기간말 대비 지표별 누락 경고와 자동 회귀 검사를 화면·품질 감사에 넣었다.
- **장기 신용시장**: ICE BofA OAS(BAMLH0A0HYM2·BAMLC0A0CM)는 FRED 공개 범위가 2023-12-12부터 약 3년임을 실제 제공 범위로 기록한다(2026년 4월부터 3년만 포함한다는 제공처 공지). 장기 지표로 NFCI 하위지수 3종(NFCICREDIT·NFCIRISK·NFCILEVERAGE, 1971-01-08~), ANFCI(1971년~), BAA10Y(일별 1986-01-02~), BAA10YM(월별 1953-04-01~)을 FRED 메타데이터 실측 후 추가했다. 서로 다른 스프레드·금융여건 지수는 병합하지 않고 국면 비교·Risk·주간 보고서에서 병행 표시한다.
- **분야별 커버리지 확장**: FRED 63→86개 시리즈. 노동(CCSA·LNS12300060), 기업활동(CFNAI·DGORDER), 가계신용(TOTALSL·TDSP), 부동산(MORTGAGE30US·MSPUS), 은행(TOTLL·BUSLOANS·DRALACBS), 재정(FYFSD·GFDEGDQ188S), 무역(BOPGSTB), 생산성(OPHNFB·ULCNFB), 투자(PNFI)를 분석 질문 기준으로 추가했다. 기존주택판매(EXHOSLUSM495S)는 FRED 공개 범위가 약 1년으로 실측돼 제외했다. 전 시리즈를 경제 분야 15개로 분류하고 중복 의미(BLS/FRED 재배포, 일별/월별, 수준/비율, NFCI/ANFCI/하위지수, OAS/Baa 스프레드)를 데이터 카탈로그에 구분 표시한다. 케이스-실러(CSUSHPINSA) 계절조정 표기를 NSA로 정정했다.
- **주식·ETF 제약**: 일봉 최근 10년 유지, 모든 수익률은 배당 제외 가격수익률로 라벨링한다. 종가는 제공처 공표값이며 분할 조정 여부를 단정하지 않고, 배당 조정가·총수익률은 미제공이라 계산·표시하지 않는다. 10년 초과 기간 요청은 저장 범위와 함께 범위 부족 사유를 표시한다. DIA 상대 수익률은 Nasdaq 일봉(price_history)을 사용하도록 고쳤다. 합법적 무료 대안은 V1.1에서 검토한 범위(Stooq 봇 차단, Finnhub 캔들 유료) 외에 새로 채택한 것이 없으며 유료 구독은 실행하지 않았다.
- **역사적 분석**: 전일(직전 관측)·전주·전월·전년 변화(절대+%), 5·10·20년 평균(부분 구간 표시), 역사적 백분위, NBER 경기침체기 평균(USREC), 과거 충격(2008-09-15·2020-02-19·2022-03-16) 전후 3·12개월 변화, 변화 속도(최근 3개월 vs 직전 3개월), 결측 구간·최장 간격·처리 방법, 금리·스프레드는 %p 변화 우선 표시를 추가했다. 상관계수는 빈도가 다르면 월말 집계 후 공통 월로 계산하고 공통 기간·방법을 표시한다(보간 없음). 빈티지 시리즈는 최신 수정치 기준임과 당시 공개값 확인 경로를 명시한다.
- **종합 보고서**: 주간 스냅샷 historicalContext에 BAA10YM·NFCICREDIT·ANFCI, 5·10·20년 평균, 경기침체기 평균, 지표별 한계를 추가하고, 서술 지침에 역사적 이례성·장기 평균 대비 최근 변화·과거 국면과의 유사점과 차이점·한계 명시를 요구했다.
- **운영**: 기존 정기 작업 5개의 주기·등록은 변경하지 않았다. 일상 FRED 갱신은 카탈로그 기반이라 신규 시리즈가 자동 포함된다. 제출 후 post_submit_action runBackfill(scope=v12)이 SEC 재무 재수집+신규 FRED 시리즈 전체 이력+커버리지 감사를 실제 저장소에서 1회 실행한다. 외부 계정 연결·유료 결제·데이터 영구 삭제 없음.

### Analytical Intelligence & Research Validation (2026-12-13)
- **연구 엔진**: `server/src/research.ts`가 저장된 지표 관측·Nasdaq 일봉·SEC XBRL·ALFRED 빈티지·검증 뉴스·캘린더·커버리지 감사만으로 결정적으로 계산한다. 외부 호출·유료 결제·계정 연결·정기 작업 변경·외부 공개는 하지 않았다. 보고서 묶음은 `research_reports`에 스냅샷으로 저장하고, 데이터 지문이 바뀌면 오래된 스냅샷임을 표시한다. 제출 후 `generateResearchReports`를 실제 저장소에서 1회 실행해 세 보고서를 만든다.
- **데이터 검사**: 카탈로그 122개 시리즈(FRED 86개), 핵심 시리즈의 최신/최초 관측·빈도·단위·계절조정·결측·빈티지·정의 변경·판정을 표시한다. ICE OAS 약 3년, SP500/DJIA 2016년 이후, ETF 일봉 약 10년·배당 제외, QQQ(나스닥100)와 나스닥 종합지수 차이, XBRL 충돌·수정·단위 불일치, 빈티지 최초값과 현재값을 분리한다. 비교 불가능한 시리즈는 연결하지 않는다.
- **정량 도구**: 역사 평균·중앙값·백분위, 이동평균·이동 Z-score, 기간 변화, 이동 변동성, 최대/현재 낙폭, 이동 상관, 상대수익률, 경기침체 평균, 발표일 이벤트 스터디를 지표 성격에 맞게 적용한다. 금리·스프레드는 %p, 가격은 로그수익률, 가격지수는 전년동월비, 고용은 월 증감으로 변환하며 계산식·표본·결측 처리·한계를 함께 반환한다.
- **경제 상태·국면·상호작용**: 성장/투자, 노동, 물가, 가계, 기업, 부동산, 통화, 재정, 유동성, 신용/스트레스, 무역/환율 11개 영역을 독립 분석한 뒤 종합한다. 닷컴·금융위기·저금리·코로나·인플레이션 긴축 국면은 선정 근거·표본 수·구조 차이와 함께 비교하고, 유사성을 전망으로 쓰지 않는다. 시장 상호작용은 변화 기준 상관·이동 상관·부분 표본·전달 경로·증거 강도를 분리한다.
- **세 시험 보고서**: A Daily Market Intelligence, B US Macroeconomic Historical Review, C Financial Risk Assessment를 한국어 연구 보고서로 생성한다. 각 보고서는 연구 질문, 주요 발견, 근거 수치(시리즈·기준일·값·원문 링크), 차트, 역사 비교, 메커니즘, 대안 설명, 불확실성, 확인할 변수, 출처를 포함한다. 종합 위험 점수와 위기 확률은 만들지 않는다.
- **자체 감사와 미해결 질문**: 근거 수치 저장 데이터 대조, GDP 기여도 항등식, 명목·실질·손익분기 공통 관측일 대조, 단위·연율화, 짧은 표본, 지수/ETF, 가격/총수익률, XBRL 충돌, 빈티지·미래 정보, 상관의 인과 해석, 뉴스 검증 수준을 검사한다. 답하지 못한 질문은 데이터 부족·분석 방법 부족·실행 환경 제한·경제적 식별 불가능성으로 구분해 다음 우선순위로 남긴다.
- **샌드박스 실측 한계**: 역사적 사건 DB가 비어 있어 사건 기반 이벤트 스터디는 GDP·산업생산 최초 공개일 기반으로 제한했고, 고용(PAYEMS) 빈티지가 없어 산업생산으로 대체했음을 표시한다. 빈티지는 10개 시리즈만 저장된 상태였다. 이 한계는 감사 경고로 남긴다.

### Production Design Integration — 시험 모드 (2026-12-13)
- 기존 실서비스를 기본값으로 유지하고, 헤더의 "새 디자인 시험"으로만 진입하는 비공개 시험 모드를 추가했다. 승인 전에는 기존 화면이 바뀌지 않으며, 시험 모드에서 "기존 화면으로 돌아가기"로 즉시 복귀한다. 같은 DB·액션·사용자 상태(북마크·읽음)를 공유하므로 두 화면의 데이터가 어긋나지 않는다.
- 기능 일대일 대응: 뉴스 수집·검증/전체 새로고침(시험 모드 데이터 갱신 메뉴), 뉴스 상세(기존 오버레이 재사용), 검색·북마크·읽음·정렬(아카이브 화면 재사용), 장기 시계열(지표 탐색), 기업 재무제표(CompanyFinancialsPanel 재사용), 정책 추적(정치 화면+BillsPanel), 일정(날짜별 일정 화면), 과거 국면 비교(국면 화면), 데이터 커버리지·자동 갱신·출처·설정(기존 SourcesView 재사용).
- 신규 서버 액션 `getPricePanel`: 24종목 Nasdaq 일봉을 기간별로 잘라 기간 가격수익률·연율 변동성(로그수익률 표준편차×√252)·최대 낙폭·표본 범위/수를 전체 저장 봉으로 계산하고 차트 점만 축약한다. 배당 제외 가격수익률임을 명시하고 총수익률은 계산하지 않는다.
- `getRegimeComparison`에 현재값의 전체 표본 백분위와 표본 범위·수를 추가했다(SPY는 롤링 1년 수익률 표본). 국면 평균·표본 수·선정 근거는 기존 계산 그대로다.
- 지표 탐색은 대시보드 카탈로그(FRED 86개 포함 122개)를 검색·제공처·분야로 거르고 최대 4개를 수준/지수화/전년 대비로 비교한다. 관측 기간과 발표일(releaseDate)을 분리 표시하고 발표일 미기록은 미기록으로 남긴다. CPI·PCE 관측월은 홈 물가 패널에서 각각 표시하고 연준 2% 목표는 전체 PCE에만 표기한다.
- Connect는 회계적 근사(명목≈실질+손익분기, 공통 관측일 잔차 표시·원인 단정 금지), 관측 상관(공통 구간·표본·방법 표시), 경제학적 가설을 배지로 구분한다. 상관 계산은 기존 getHistoricalStats의 빈도 정렬(월말 집계) 규칙을 따른다.
- 모바일은 READ·EXPLORE·CONNECT+9개 메뉴 동시 노출을 없애고 현재 화면 바+전체 메뉴 시트+하단 4개(홈·시장·지표·더보기)로 압축했다. 데스크톱은 READ/EXPLORE/CONNECT 그룹과 9개 세부 메뉴를 유지한다.
- 검증: 샌드박스 실데이터로 getPricePanel(SPY 10년 +211.7%, 변동성 18.3%, 최대 낙폭 -34.1%, 표본 2,514거래일)과 getRegimeComparison(백분위·표본 범위 반환)을 직접 호출해 확인했다. 화면 조작 검증은 감사 프로브로 수행한다.

### 차트 표현 정밀 개선 (2026-12-13)
- 데이터·계산·서버 액션은 변경하지 않고 표현만 개선했다. 공용 차트 체계(시리즈 팔레트 6색·격자·0선 토큰)를 라이트/다크에 정의해 기존 화면과 새 디자인 시험 모드가 같은 규칙을 쓴다.
- 선그래프: 축 경계를 1/2/5 눈금으로 넓혀 깨끗한 틱만 표시하고, 큰 값은 만/억/조로 압축해 잘림을 막았다. 날짜 틱은 표시 구간에 맞춰 연/연-월/월-일로 바꾸고 최대 6개를 균등 배치해 시작·끝 날짜가 항상 보인다. 범례에 시리즈 최신값을 병기하고 0 교차 시 0선을 그린다.
- 워터폴: 측정 너비 SVG로 재작성해 y축 눈금·격자·0선·누적 점선 연결·막대 밖 수치 라벨·밴드 너비에 맞춘 카테고리 줄바꿈을 적용했다. 기여도 막대에는 -최대/0/+최대 축 눈금을 추가했다.
- 히트맵: 범례 그라데이션을 타일과 같은 색 혼합으로 맞추고 타일 라벨의 티커 중복을 제거했다. 국면 막대는 음수를 0선 왼쪽에 그리도록 고치고(기존에는 절댓값만 왼쪽부터 그림) 축 눈금과 격자를 추가했다. 스파크라인 가로축은 행 순서가 아닌 시간 비례로 바꿨다.

### 새 디자인 확정 및 그룹 드롭다운 메뉴 (2026-12-13)
- 사용자가 통합 디자인(READ·EXPLORE·CONNECT)을 기본 디자인 모델로 확정했다. 새 디자인이 기본 화면으로 열리고 "시험 모드" 표기는 제거했다. 기존 화면은 헤더의 "기존 화면"으로 계속 접근할 수 있어 기존 기능(경제·리스크 패널, 빈티지 이력 등)과 저장 데이터, 북마크·읽음 상태가 모두 보존된다. 서버 액션·DB·자동 갱신은 변경하지 않았다.
- 데스크톱 주요 메뉴: 읽기·분석하기·관계 탐색에 마우스를 올리거나 클릭하면 해당 그룹의 세부 항목이 헤더 아래로 슬라이드되어 펼쳐진다(한 번에 한 그룹, Esc·바깥 이동 시 닫힘, 키보드 포커스 시 열림). 항상 노출되던 9개 세부 메뉴 행은 제거했다. 모바일 전체 메뉴는 같은 그룹을 아코디언으로 펼쳐 보여준다.

### 새 디자인 단일 화면 최종 확정 (2026-12-13)
- 사용자가 새 디자인 화면으로 공간을 최종 확정했다. 통합 디자인(READ·EXPLORE·CONNECT)이 유일한 화면이며, 헤더의 "기존 화면" 진입과 기존 탭 화면(홈·시장·경제·정치·기업·리스크·연구·달력) 코드는 제거했다. `trial.tsx`는 `design.tsx`(FinancialMonitorShell)로 이름을 바꿨다.
- 기존 화면에만 있던 기능은 새 디자인 안으로 옮겨 보존했다: 업종 수익률표·실적 캘린더·금리/신용/유동성 리스크 분석·SPY 역사 통계는 금융시장 분석 하단, 선택 지표 역사 통계·GDP/소득/물가 경제 분석은 장기 경제지표 탐색 하단(선택 지표 CSV 다운로드 추가), 과거 국면 패널은 역사적 국면 비교 하단, 기업별 역사 통계는 기업 재무 분석 하단, ALFRED 빈티지 이력은 출처·설정에 배치했다. 아카이브·출처/설정·뉴스 상세는 기존 컴포넌트를 그대로 재사용한다.
- 서버 액션·DB 스키마·저장 데이터·자동 갱신 작업은 변경하지 않았다.

### Institutional Research Engine (2026-12-13)
- **Research 영역 추가**: EXPLORE 그룹에 "Research · 기관 연구 엔진" 화면을 추가했다. 기존 화면·데이터·자동 갱신·사용자 상태는 보존했고, 정기 작업 변경·유료 구매·신규 계정·외부 공개·데이터 삭제는 하지 않았다.
- **기관 방법론 조사 (공개 문서 확인, 형식 모방 없음)**: Atlanta Fed GDPNow https://www.atlantafed.org/research-and-data/data/gdpnow · Cleveland Fed Inflation Nowcasting https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting · Chicago Fed NFCI https://www.chicagofed.org/research/data/nfci/about · NY Fed ACM https://libertystreeteconomics.newyorkfed.org/2014/05/treasury-term-premia-1961-present/ · NY Fed 수익률곡선 프로빗 계수 https://docs.pyeconomics.dev/en/main/reference/models/macro/recession_probability.html · 연준 Financial Stability Report https://www.federalreserve.gov/publications/2026-november-financial-stability-report-purpose-and-framework.htm · FRED-MD/QD https://macroforecast.readthedocs.io/en/latest/datasets/fred_md.html · Philadelphia Fed SPF https://www.philadelphiafed.org/-/media/frbp/assets/economy/articles/economic-insights/2019/q4/eiq419-spf-50.pdf · BlackRock CMA https://www.blackrock.com/institutions/en-zz/insights/charts/capital-market-assumptions · Kenneth French https://mba.tuck.dartmouth.edu/pages/faculty/Ken.french/Data_Library/f-f_5_factors_2x3.html · Damodaran https://pages.stern.nyu.edu/~adamodar/podcasts/valspr23/session6slides.pdf · OFR FSI https://www.financialresearch.gov/financial-stress-index/ . 각 방법의 데이터 처리·변수·모형·검증·전망 평가와 필요 입력 대 확보/미확보를 화면에 대조 표기한다.
- **데이터 전수 감사**: 저장 행에서 시리즈별 기간·관측 수·월별 결측률·발표일 기록 비율·활용처(활용 매트릭스)를 계산한다. 수집 횟수(provider_logs 실측 시도)와 추정 API 호출량(operation_runs 선언값 합산)을 분리 표기하며, 커넥터 배치는 실제 HTTP 호출 수와 다를 수 있음을 명시한다. 화면 표시만 하고 엔진이 쓰지 않는 시리즈와 필요하나 미확보인 데이터를 구분한다.
- **정량 엔진** (`server/src/institute.ts`): OLS·Newey–West·프로빗 IRLS·주성분(거듭제곱법)을 코드로 구현해 저장 데이터만으로 계산하고 실행 스냅샷(institute_runs)에 저장한다. LLM 통계 생성 없음. 연구 A 경기순환(z-score 모멘텀 합성, Sahm 갭, NY Fed 계수 재현+자체 프로빗 AUC/Brier/표본 외), B 인플레이션 지속성(AR(1) 반감기, 확장 표본 12개월 표본 외 RMSE를 랜덤워크·12개월 평균과 비교), C 금융환경(단변량 회귀+NW t+부분 표본+다중공선성 공개), D 상관구조(24개 자산 이동 상관·PC1·국면·베타·사건 반응), E 기업 성장·가치(CAGR·마진·FCF·ROE·배수). 각 연구에 표본·방법·진단·한계·부족 입력을 병기한다.
- **연구 데이터 확장 조사**: FRED-MD/QD 빈티지, SPF, ACM, GDPNow 이력, Cleveland 나우캐스트, Z.1 https://www.federalreserve.gov/Releases/z1/DEFAULT.HTM , SLOOS https://www.federalreserve.gov/data/sloos.htm , CFTC COT https://www.cftc.gov/MarketReports/CommitmentsofTraders/HistoricalCompressed/index.htm , French 요인, OFR FSI의 접근·범위·조건·비용·용량·중복·우선순위를 확인해 표기했다. 실제 수집은 별도 승인 사항이라 실행하지 않았다. 일중 데이터·컨센서스·금리선물·옵션·전체 시장/상장폐지·배당 조정 가격은 데이터 갭으로 관리한다.
- **가설·전망 관리**: research_hypotheses(H-A1~H-E1 초기 과제, 질문·선행연구·메커니즘·필요 데이터·방법·경쟁 가설·결과·반대 증거·실패 원인·불확실성)와 research_forecasts(생성 시각·빈티지·대상 기간 고정, 예측값 수정 불가, 실제값 1회만 기록해 오차 평가)를 추가했다. 사후 수정으로 성공 표시가 불가능함을 샌드박스에서 검증했다.
- **보고서 연동**: 일간·주간·월간 보고서가 엔진 실행 스냅샷의 연구 결과를 근거로 쓰도록 연동 원칙을 화면에 명기했다.
- **샌드박스 실측**: 지표 122개 시리즈 관측 413,820건, 가격 24종목 59,807행, XBRL 11,514건, 빈티지 10개 시리즈 90,390행. 연구 A 합성 모멘텀 +0.05σ(2026-10, 가용 7/8), 침체확률 17.3%. 연구 B AR 표본 외 RMSE 1.10%p로 랜덤워크·12개월 평균(0.86%p)보다 나빠 단순 기준 우위를 그대로 보고한다. 연구 D 최근 126일 평균 상관 0.140·PC1 36.2%(전체 0.309·52.7%). 제출 후 post_submit_action runInstituteEngine으로 실제 저장소에서 1회 실행한다.

### Research Intelligence 고도화 (2026-12-13)
- **독립 감사**: 기존 5개 연구를 다른 경로로 재계산했다. 모멘텀 합성지수는 전체 표본 표준화가 과거 값에 미래 정보를 포함함을 확장창 z(과거만 사용)와 대조해 확인했고(상관·평균 절대차 병기), 수익률곡선 프로빗은 격자탐색 MLE로 계수를 재현했으나 NY Fed 공개 계수와 자체 계수가 달라 침체확률이 갈림을 명시했다. 근원 PCE AR 지속성은 부분 표본 구조 변화, 인플레이션 표본 외 평가는 DM형 손실차 검정, NFCI 선행 관계는 선행-후행 교차상관·임계값 비선형성·부분 표본, 24개 자산 PCA는 PC2·PC3·Marchenko–Pastur 무작위 기준·참여율·하락/상승 비대칭으로 보강했다. 명목=실질+손익분기 잔차는 FRED T10YIE 정의상 구성적으로 0임을 확인해 프리미엄 해석을 금지했다.
- **기존 데이터 최대 활용**: 새 수집 없이 동적 관계·시차·비선형성·구조 변화·시장 레짐·공통요인(거시 패널 PCA)까지 답할 수 있는 범위와, 컨센서스·요인 수익률·빈티지 패널 없이는 답할 수 없는 범위를 구분해 표시한다. 경제물리학 진단(변동성 군집 |수익률| 자기상관, Hill 꼬리 지수, 참여율)은 상관구조 문제에만 선택 적용하고 정책·인과 판단에는 쓰지 않는다.
- **자율 연구 엔진**: 이상 현상 스캔과 감사 발견에서 검증 가능한 연구 질문을 생성해 경쟁 가설·구별 방법·계산 결과·반례·불확실성·후속 질문과 함께 `research_questions`에 저장한다. 미검증 가설은 testing/inconclusive로만 두며 확정 지식으로 저장하지 않는다. 상관과 인과를 구분한다.
- **경험·실패 기억**: 성공 방법론·실패 모형·반증 가설·데이터 한계·계산 오류·수정 이력을 `research_experience`에 구조화 저장하고 키워드 검색으로 재사용한다. 신뢰 수준(단일 사례/반복 검증/반례 탐색 완료)을 구분하며 단일 실패로 일반 법칙을 갱신하지 않는다. 금리 인하 후 하락은 실제 사건이 아닌 사용자 제시 예시 시나리오로 명시해 절차만 기록했다.
- **Muse Intelligence Benchmark**: 평가(eval) 문제와 개발(dev) 문제를 분리한 문제 은행, A 기본 LLM부터 E 연구·검증 시스템까지 동일 문제 비교, 구성 요소 기여도 ablation(B−A 데이터, C−B 도구, D−C 기억, E−D 검증), 9개 차원 루브릭 기록을 구현했다. 숫자 평가 문제는 같은 모델이 다섯 구성으로 풀고 저장 데이터에서 계산한 기대값으로 자동 채점하는 실험 액션을 제공하며, 기록된 실행이 없으면 성능 개선으로 보고하지 않는다. 구현 완료와 연구 성과 검증 완료를 구분한다.
- 기존 Research 기능·데이터 파이프라인·정기 작업은 보존했고, 새 데이터 수집·외부 서비스 변경·유료 결제·외부 공개·데이터 삭제는 하지 않았다.

### 연구 지능 통합 고도화 (2026-12-13, 우선순위 P0~P2)
- **P0 계산 오류 수정**: 연구 A 합성지수를 전체 표본 표준화에서 확장창(과거 관측만, 최소 60개월) 표준화로 교체해 과거 값의 미래 정보 포함을 제거(전체 표본 값은 비교 병기). Sahm 갭은 공식 정의대로 현재월을 최소값에서 제외. 수익률곡선 프로빗 표본 외 평가는 학습 결과 실현 시점이 평가 구간과 겹치지 않도록 2009년을 비우는 purge 적용. 연구 D는 4일 초과 간격 수익률 제외, 사건 반응 기준 구간과 사건 창 분리. 연구 E는 FCF·ROE·부채비율·주식보상을 같은 연간 기간말 사실끼리만 결합하고 CAGR 기간 검증. 하락/상승 상관 비대칭은 같은 504거래일 창에서 비교. 명목=실질+손익분기 잔차는 항등식임을 명시. `runReproductionTests`가 OLS·프로빗(IRLS vs 격자탐색)·PCA·Hill 알려진 답 복원, 확장창 미래 정보 차단, 기준일 관측 제외, 도구 결정성, 기억 검색을 검증한다.
- **P0 분석 도구 인터페이스** (`server/src/agent.ts`): 회귀(OLS+Newey–West), 프로빗, PCA, 이동 상관, Hill, 시차 상관, 확장창 합성, AR 지속성+표본 외 평가, 사건 반응, 이상 스캔, 기억 검색 등 13개 결정적 도구를 등록했다. LLM이 도구를 직접 선택·실행하고, 모든 도구는 기준일(asOf) 이후 관측을 구조적으로 제외하며 빈티지 보유 시리즈는 당시 값을 쓴다. 표본·방법·누출 방지 근거를 함께 반환한다.
- **P0 실제 기억 검색**: 경험·연구 질문·가설 원장을 단어+문자 바이그램 TF-IDF(길이 정규화)로 순위 검색한다. 벤치마크 문제·답은 색인하지 않아 검색으로 기대값이 새지 않는다. 에이전트와 벤치마크 D/E가 이 검색을 실제로 사용한다(문제별 수작업 기억 문구 제거).
- **P0 벤치마크 재설계 (V2)**: 시드 기반 매개변수 템플릿으로 독립 문제를 생성하고 eval/dev 조합 충돌을 제외·재추출한다. 기대값은 도구로 계산해 서버에만 동결하고 클라이언트·프롬프트에 노출하지 않는다. A~E는 동일 질문·답변 형식·단계 예산·프롬프트 템플릿을 받고 데이터(B)·도구(C)·기억(D)·검증(E)만 다르며, 프롬프트 해시·조건·도구 호출 수·소요 시간을 셀마다 기록한다. 기존 템플릿 실행은 목록에만 남기고 V2 요약에서 제외한다.
- **P1 자율 연구 계획 엔진**: 사전 정의되지 않은 질문에 대해 기억 검색 → 계획 → 도구 선택·실행 → 경쟁 가설 포함 초안 → 검증 수정을 수행한다(`runResearchAgent`). **검증 및 답변 선택**: 초안과 최종 숫자 답을 모두 채점해 검증 단계의 오차 변화(개선/악화 셀)를 측정한다. **연구 이력 버전 관리**: 에이전트 실행은 append-only 버전으로 쌓이고, 가설·질문 수정 전 스냅샷을 `research_versions`에 남긴다.
- **P2 경험 전이·가설 발견**: D−C를 미지 평가 문제에서의 기억 전이로 측정한다. `discoverHypotheses`는 이상 현상 스캔에서 독립 검증 가능한 가설을 제안받아 도구로 검증하고 연구 질문으로 등록하되, 단일 실행으로 지지 판정하지 않는다.
- 새 데이터 수집·외부 서비스·정기 작업 변경은 없다. 모든 계산은 저장 데이터와 코드로 수행하고 LLM은 계획·도구 선택·해석·검증만 담당한다.
