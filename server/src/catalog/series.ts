// Indicator series catalog (P2-1 data module).
// Adding an indicator is a data edit in this file: append a
// SeriesDef to SERIES_CATALOG (and a domain/category mapping if
// new). Collectors, dashboard and analysis read the catalog;
// no collector code changes are needed for a new series.

export type ProviderId =
  | "bls"
  | "fred"
  | "treasury"
  | "fedreg"
  | "fedrss"
  | "quotes"
  | "congress"
  | "bea"
  | "calendar"
  | "finnhub"
  | "nasdaq";

export const PROVIDER_META: Record<
  ProviderId,
  {
    labelKo: string;
    descriptionKo: string;
    needsKey: boolean;
    keySetting?: string;
    // Muse custom connector holding the API key in the Secure Vault
    // (custom.fred / custom.bea). The key never enters this Space.
    connector?: string;
    docsUrl: string;
  }
> = {
  bls: {
    labelKo: "BLS (노동통계국)",
    descriptionKo: "CPI·근원 CPI·실업률·비농업 고용·임금·PPI. 공개 API v2, 키 없이 호출 (미등록 한도 내).",
    needsKey: false,
    docsUrl: "https://www.bls.gov/developers/",
  },
  fred: {
    labelKo: "FRED 공식 API (세인트루이스 연준)",
    descriptionKo: "국채 수익률·신용 스프레드·VIX·달러지수·WTI·유동성 등 금리·위험 시리즈. API 키는 Muse Secure Vault의 custom.fred 커넥터에 보관되며 Space에는 저장되지 않습니다. 인증 요청은 api.stlouisfed.org로만 나갑니다.",
    needsKey: false,
    connector: "custom.fred",
    docsUrl: "https://fred.stlouisfed.org/docs/api/fred/",
  },
  treasury: {
    labelKo: "Treasury FiscalData",
    descriptionKo: "연방 총 공공부채 (Debt to the Penny) 일별 원본.",
    needsKey: false,
    docsUrl: "https://fiscaldata.treasury.gov/api-documentation/",
  },
  fedreg: {
    labelKo: "Federal Register",
    descriptionKo: "행정명령·연방 규제·규칙안·고시 원문 목록과 의견 제출 마감일.",
    needsKey: false,
    docsUrl: "https://www.federalregister.gov/developers/documentation/api/v1",
  },
  fedrss: {
    labelKo: "Federal Reserve RSS",
    descriptionKo: "연준 통화정책·전체 보도자료 RSS와 FOMC 회의 일정 원본 페이지.",
    needsKey: false,
    docsUrl: "https://www.federalreserve.gov/feeds/feeds.htm",
  },
  quotes: {
    labelKo: "일봉 이력 (Muse finance)",
    descriptionKo: "지수·업종·종목 ETF와 관심 종목의 일봉 종가 이력(차트·기간 수익률 계산용). 현재가는 Finnhub가 담당하며, 이 채널은 이력만 보완합니다.",
    needsKey: false,
    docsUrl: "https://finance.yahoo.com/",
  },
  finnhub: {
    labelKo: "Finnhub 시세·실적 캘린더",
    descriptionKo: "주요 ETF 대리지표(SPY·QQQ·DIA·IWM), 업종 ETF 11종, 개별 종목(AAPL·NVDA·MSFT·관심 종목) 현재가·전일 대비·당일 고저와 실적 캘린더(EPS·매출 예상 포함). API 키는 Muse Secure Vault의 custom.finnhub 커넥터에 보관되며 Space에는 저장되지 않습니다. 인증 요청은 finnhub.io로만 나갑니다. 무료 한도는 분당 60회입니다.",
    needsKey: false,
    connector: "custom.finnhub",
    docsUrl: "https://finnhub.io/pricing",
  },
  congress: {
    labelKo: "Congress.gov API",
    descriptionKo: "법안 번호·제목·발의자·위원회·최신 입법 활동·진행 단계와 위원회 청문회 일정. API 키는 Muse Secure Vault의 custom.congress-gov 커넥터에 보관되며 Space에는 저장되지 않습니다. 인증 요청은 api.congress.gov로만 나가고 User-Agent와 X-Api-Key 헤더를 사용합니다.",
    needsKey: false,
    connector: "custom.congress-gov",
    docsUrl: "https://api.congress.gov/",
  },
  calendar: {
    labelKo: "경제·정치 캘린더 (공식 일정)",
    descriptionKo: "BEA·Census·EIA·TreasuryDirect·연준 공식 발표 일정은 서버가 직접 수집합니다. BLS 일정(bls.gov가 이 실행 환경의 직접 접근을 403으로 차단)과 기업 실적 일정(IR 확인)은 에이전트 작업으로 수집해 같은 캘린더에 저장합니다. 시간은 미국 동부시간 원본과 한국 시간을 함께 표시합니다.",
    needsKey: false,
    docsUrl: "https://www.bea.gov/news/schedule",
  },
  nasdaq: {
    labelKo: "Nasdaq 공식 API (일봉 OHLCV)",
    descriptionKo: "전체 상장종목(Nasdaq 스크리너 약 7,400개 증권, 보통주·ADR 약 5,600개)과 상위 500종목(S&P 500 구성종목)의 목록·시가총액·당일 거래대금, 등급 순 일봉 시가·고가·저가·종가·거래량(무료 범위 최근 약 10년). 구성종목 목록은 Wikipedia 목록의 유지 관리 미러(datasets CSV), 거래소·CIK는 SEC company_tickers_exchange에서 가져옵니다. 스크리너가 시가총액을 제공하지 않는 종목(SPAC·폐쇄형펀드·복수 주식종류 등)은 SEC 공시 발행주식수×최신 가격으로 보완해 출처를 구분 표시하고, 주식수를 확인할 수 없으면 미분류로 남깁니다. 배당 조정가·총수익률은 이 제공처가 제공하지 않아 합성하지 않으며, 현재 상장 기준이라 과거 시장 폭에는 생존편향이 있습니다. 지수 수준은 FRED SP500·DJIA·NASDAQCOM으로 별도 저장합니다.",
    needsKey: false,
    docsUrl: "https://api.nasdaq.com/",
  },
  bea: {
    labelKo: "BEA API (경제분석국)",
    descriptionKo: "실질 GDP·소비 증가율, PCE 가격지수, 개인소득·소비·저축률 등 국민소득·생산 계정(NIPA). API 키는 Muse Secure Vault의 custom.bea 커넥터에 보관되며 Space에는 저장되지 않습니다. 인증 요청은 apps.bea.gov로만 나갑니다.",
    needsKey: false,
    connector: "custom.bea",
    docsUrl: "https://apps.bea.gov/api/",
  },
};

// --- Indicator series catalog ---

export interface SeriesDef {
  provider: ProviderId;
  seriesId: string;
  titleKo: string;
  unit: string;
  frequency: "daily" | "weekly" | "monthly" | "quarterly" | "annual";
  seasonal: "SA" | "NSA" | "NA";
  category: string;
  sourceUrl: string;
}

const bls = (seriesId: string, titleKo: string, unit: string, seasonal: "SA" | "NSA", category: string): SeriesDef => ({
  provider: "bls",
  seriesId,
  titleKo,
  unit,
  frequency: "monthly",
  seasonal,
  category,
  sourceUrl: `https://data.bls.gov/timeseries/${seriesId}`,
});
const fred = (
  seriesId: string,
  titleKo: string,
  unit: string,
  frequency: "daily" | "weekly" | "monthly" | "quarterly" | "annual",
  seasonal: "SA" | "NSA" | "NA",
  category: string,
): SeriesDef => ({
  provider: "fred",
  seriesId,
  titleKo,
  unit,
  frequency,
  seasonal,
  category,
  sourceUrl: `https://fred.stlouisfed.org/series/${seriesId}`,
});

export const SERIES_CATALOG: SeriesDef[] = [
  // BLS — 물가·고용
  bls("CUSR0000SA0", "소비자물가지수 (CPI 전체)", "지수 1982-84=100", "SA", "prices"),
  bls("CUSR0000SA0L1E", "근원 CPI (식품·에너지 제외)", "지수 1982-84=100", "SA", "prices"),
  bls("WPSFD49207", "생산자물가지수 (PPI 최종수요)", "지수 2009-11=100", "SA", "prices"),
  bls("LNS14000000", "실업률", "%", "SA", "labor"),
  bls("LNS11300000", "경제활동참가율", "%", "SA", "labor"),
  bls("CES0000000001", "비농업 고용 수준", "천 명", "SA", "labor"),
  bls("CES0500000003", "시간당 평균임금 (민간)", "달러/시간", "SA", "labor"),
  bls("JTS000000000000000JOL", "구인 건수 (JOLTS)", "천 건", "SA", "labor"),
  bls("JTS000000000000000QUL", "자발적 이직 건수 (JOLTS)", "천 건", "SA", "labor"),
  // FRED — 금리·신용·위험
  fred("DGS3MO", "미국 국채 3개월물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS1", "미국 국채 1년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS2", "미국 국채 2년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS5", "미국 국채 5년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS7", "미국 국채 7년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS10", "미국 국채 10년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS20", "미국 국채 20년물 수익률", "%", "daily", "NA", "rates"),
  fred("DGS30", "미국 국채 30년물 수익률", "%", "daily", "NA", "rates"),
  fred("DFII10", "미국 물가연동국채 10년물 실질수익률", "%", "daily", "NA", "rates"),
  fred("T10YIE", "10년 기대인플레이션 (손익분기 인플레이션)", "%", "daily", "NA", "rates"),
  fred("T10Y2Y", "장단기 금리차 (10년-2년)", "%p", "daily", "NA", "rates"),
  fred("T10Y3M", "장단기 금리차 (10년-3개월)", "%p", "daily", "NA", "rates"),
  fred("DFF", "연방기금 실효금리", "%", "daily", "NA", "rates"),
  fred("BAMLH0A0HYM2", "하이일드 신용 스프레드 (OAS)", "%p", "daily", "NA", "credit"),
  fred("BAMLC0A0CM", "투자등급 신용 스프레드 (OAS)", "%p", "daily", "NA", "credit"),
  fred("VIXCLS", "VIX 변동성 지수", "지수", "daily", "NA", "risk"),
  fred("NFCI", "시카고 연은 금융여건지수 (NFCI)", "지수", "weekly", "NA", "risk"),
  fred("STLFSI4", "세인트루이스 연은 금융스트레스지수", "지수", "weekly", "NA", "risk"),
  // FRED — 외환·원자재
  fred("DTWEXBGS", "달러지수 (광의, 명목)", "지수 2006-01=100", "daily", "NA", "fx"),
  fred("DEXKOUS", "원/달러 환율", "원/달러", "daily", "NA", "fx"),
  fred("DEXJPUS", "엔/달러 환율", "엔/달러", "daily", "NA", "fx"),
  fred("DCOILWTICO", "WTI 원유 가격", "달러/배럴", "daily", "NA", "commodity"),
  // EIA weekly petroleum stocks via FRED (EIA direct files are
  // Akamai-blocked from this environment and the EIA API needs a key;
  // these are the same official EIA series republished by FRED).
  fred("WCESTUS1", "미국 원유 재고 (전략비축 제외, EIA)", "천 배럴", "weekly", "NA", "commodity"),
  fred("WCSSTUS1", "미국 전략원유비축 (SPR, EIA)", "천 배럴", "weekly", "NA", "commodity"),
  fred("WGTSTUS1", "미국 휘발유 재고 (EIA)", "천 배럴", "weekly", "NA", "commodity"),
  fred("WDISTUS1", "미국 증류유 재고 (EIA)", "천 배럴", "weekly", "NA", "commodity"),
  // FRED — 유동성·성장·소비
  fred("WALCL", "연준 총자산 (대차대조표)", "백만 달러", "weekly", "NA", "liquidity"),
  fred("M2SL", "M2 통화량", "십억 달러", "monthly", "SA", "liquidity"),
  fred("ICSA", "신규 실업수당 청구", "건", "weekly", "SA", "labor"),
  fred("INDPRO", "산업생산 지수", "지수 2017=100", "monthly", "SA", "growth"),
  fred("RSAFS", "소매판매", "백만 달러", "monthly", "SA", "growth"),
  fred("HOUST", "주택착공", "천 호 (연율)", "monthly", "SA", "growth"),
  fred("UMCSENT", "미시간대 소비자심리지수", "지수 1966Q1=100", "monthly", "NSA", "sentiment"),
  fred("GDPC1", "실질 GDP", "십억 달러 (연율)", "quarterly", "SA", "growth"),
  // FRED — 장기 거시·물가·고용·주택·지수 (V1.1 전체 이력)
  fred("CPIAUCSL", "소비자물가지수 (FRED, CPI 전체)", "지수 1982-84=100", "monthly", "SA", "prices"),
  fred("CPILFESL", "근원 CPI (FRED)", "지수 1982-84=100", "monthly", "SA", "prices"),
  fred("PCEPI", "PCE 가격지수 (FRED)", "지수 2017=100", "monthly", "SA", "prices"),
  fred("PCEPILFE", "근원 PCE 가격지수 (FRED)", "지수 2017=100", "monthly", "SA", "prices"),
  fred("PAYEMS", "비농업 고용 수준 (FRED)", "천 명", "monthly", "SA", "labor"),
  fred("UNRATE", "실업률 (FRED)", "%", "monthly", "SA", "labor"),
  fred("CIVPART", "경제활동참가율 (FRED)", "%", "monthly", "SA", "labor"),
  fred("TCU", "설비가동률", "%", "monthly", "SA", "growth"),
  fred("CSUSHPINSA", "케이스-실러 주택가격지수 (20개 도시, 계절조정 안 함)", "지수 2000-01=100", "monthly", "NSA", "housing"),
  fred("PERMIT", "주택 건축허가", "천 호 (연율)", "monthly", "SA", "housing"),
  fred("FEDFUNDS", "연방기금 실효금리 (월평균)", "%", "monthly", "NSA", "rates"),
  fred("DFII5", "미국 물가연동국채 5년물 실질수익률", "%", "daily", "NA", "rates"),
  fred("DFII30", "미국 물가연동국채 30년물 실질수익률", "%", "daily", "NA", "rates"),
  fred("T5YIE", "5년 기대인플레이션 (손익분기)", "%", "daily", "NA", "rates"),
  fred("T5YIFR", "5년 후 5년 기대인플레이션", "%", "daily", "NA", "rates"),
  fred("DAAA", "무디스 Aaa 회사채 수익률", "%", "daily", "NA", "credit"),
  fred("DBAA", "무디스 Baa 회사채 수익률", "%", "daily", "NA", "credit"),
  fred("SP500", "S&P 500 지수 수준 (FRED)", "지수", "daily", "NA", "index"),
  fred("DJIA", "다우존스 산업평균 지수 수준 (FRED)", "지수", "daily", "NA", "index"),
  fred("NASDAQCOM", "나스닥 종합지수 수준 (FRED)", "지수", "daily", "NA", "index"),
  fred("USREC", "경기침체 기간 (NBER, 1=침체)", "0/1", "monthly", "NSA", "cycle"),
  fred("GDP", "명목 GDP", "십억 달러 (연율)", "quarterly", "SA", "growth"),
  fred("CP", "기업이익 (세후, 재고·자본소비 조정)", "십억 달러 (연율)", "quarterly", "SA", "growth"),
  fred("PSAVERT", "개인저축률 (FRED)", "%", "monthly", "SA", "income"),
  fred("DSPIC96", "실질 가처분 개인소득", "십억 달러 (연율)", "monthly", "SA", "income"),
  fred("PCEC96", "실질 개인소비지출", "십억 달러 (연율)", "monthly", "SA", "growth"),
  fred("M1SL", "M1 통화량", "십억 달러", "monthly", "SA", "liquidity"),
  fred("RRPONTSYD", "연준 역레포 잔액 (ON RRP)", "십억 달러", "daily", "NA", "liquidity"),
  fred("WRESBAL", "예금기관 연준 예치금 (준비금)", "백만 달러", "weekly", "NA", "liquidity"),
  fred("DEXUSEU", "달러/유로 환율", "달러/유로", "daily", "NA", "fx"),
  fred("DEXCHUS", "위안/달러 환율", "위안/달러", "daily", "NA", "fx"),
  fred("DCOILBRENTEU", "브렌트 원유 가격", "달러/배럴", "daily", "NA", "commodity"),
  fred("PCOPPUSDM", "구리 가격 (글로벌)", "달러/톤", "monthly", "NSA", "commodity"),
  // FRED — V1.2 장기 신용·금융여건 (ICE BofA OAS의 약 3년 제한을
  // 대체하지 않고, 서로 다른 지표로 병행한다. 병합 금지.)
  fred("NFCICREDIT", "NFCI 신용 하위지수", "지수", "weekly", "NA", "risk"),
  fred("NFCIRISK", "NFCI 위험 하위지수", "지수", "weekly", "NA", "risk"),
  fred("NFCILEVERAGE", "NFCI 레버리지 하위지수", "지수", "weekly", "NA", "risk"),
  fred("ANFCI", "조정 NFCI (ANFCI, 경기 요인 제거)", "지수", "weekly", "NA", "risk"),
  fred("BAA10Y", "무디스 Baa 회사채-국채 10년 스프레드 (일별)", "%p", "daily", "NA", "credit"),
  fred("BAA10YM", "무디스 Baa 회사채-국채 10년 스프레드 (월별)", "%p", "monthly", "NA", "credit"),
  // FRED — V1.2 분야별 보완 (분석 질문 기준, 중복 의미는 구분 관리)
  fred("CCSA", "계속 실업수당 청구 (보험 실업)", "건", "weekly", "SA", "labor"),
  fred("LNS12300060", "25~54세 고용률", "%", "monthly", "SA", "labor"),
  fred("CFNAI", "시카고 연은 전국활동지수 (CFNAI)", "지수", "monthly", "NA", "business"),
  fred("DGORDER", "내구재 신규수주", "백만 달러", "monthly", "SA", "business"),
  fred("TOTALSL", "소비자신용 잔액 (전체)", "백만 달러", "monthly", "SA", "household-credit"),
  fred("TDSP", "가계 부채상환비율 (가처분소득 대비)", "%", "quarterly", "SA", "household-credit"),
  fred("MORTGAGE30US", "30년 고정 모기지 금리", "%", "weekly", "NA", "housing"),
  fred("MSPUS", "신규주택 중간 판매가격", "달러", "quarterly", "NSA", "housing"),
  fred("TOTLL", "상업은행 대출·리스 잔액", "십억 달러", "weekly", "SA", "banking"),
  fred("BUSLOANS", "상업은행 기업대출 (C&I) 잔액", "십억 달러", "monthly", "SA", "banking"),
  fred("DRALACBS", "상업은행 전체 대출 연체율", "%", "quarterly", "SA", "banking"),
  fred("FYFSD", "연방 재정수지 (회계연도)", "백만 달러", "annual", "NSA", "fiscal"),
  fred("GFDEGDQ188S", "연방 총 공공부채/GDP 비율", "%", "quarterly", "SA", "fiscal"),
  fred("BOPGSTB", "상품·서비스 무역수지", "백만 달러", "monthly", "SA", "trade"),
  fred("OPHNFB", "비농업 노동생산성 지수", "지수 2017=100", "quarterly", "SA", "productivity"),
  fred("ULCNFB", "비농업 단위노동비용 지수", "지수 2017=100", "quarterly", "SA", "productivity"),
  fred("PNFI", "민간 비주거 고정투자", "십억 달러 (연율)", "quarterly", "SA", "investment"),
  // Treasury
  {
    provider: "treasury",
    seriesId: "TOTAL_PUBLIC_DEBT",
    titleKo: "연방 총 공공부채",
    unit: "달러",
    frequency: "daily",
    seasonal: "NA",
    category: "fiscal",
    sourceUrl: "https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/",
  },
  // BEA NIPA via the custom.bea Secure Vault connector. Table/line
  // mapping is verified against the live API (see BEA_SERIES_LINES).
  {
    provider: "bea",
    seriesId: "GDP_GROWTH_Q",
    titleKo: "실질 GDP 성장률 (분기, 연율)",
    unit: "%",
    frequency: "quarterly",
    seasonal: "SA",
    category: "growth",
    sourceUrl: "https://www.bea.gov/data/gdp/gross-domestic-product",
  },
  {
    provider: "bea",
    seriesId: "PCE_GROWTH_Q",
    titleKo: "실질 개인소비지출 증가율 (분기, 연율)",
    unit: "%",
    frequency: "quarterly",
    seasonal: "SA",
    category: "growth",
    sourceUrl: "https://www.bea.gov/data/income-saving/personal-income",
  },
  {
    provider: "bea",
    seriesId: "PCE_PRICE_M",
    titleKo: "PCE 가격지수",
    unit: "지수",
    frequency: "monthly",
    seasonal: "SA",
    category: "prices",
    sourceUrl: "https://www.bea.gov/data/personal-consumption-expenditures-price-index",
  },
  {
    provider: "bea",
    seriesId: "CORE_PCE_PRICE_M",
    titleKo: "근원 PCE 가격지수 (식품·에너지 제외)",
    unit: "지수",
    frequency: "monthly",
    seasonal: "SA",
    category: "prices",
    sourceUrl: "https://www.bea.gov/data/personal-consumption-expenditures-price-index",
  },
  {
    provider: "bea",
    seriesId: "PERSONAL_INCOME_M",
    titleKo: "개인소득",
    unit: "백만 달러 (연율)",
    frequency: "monthly",
    seasonal: "SA",
    category: "income",
    sourceUrl: "https://www.bea.gov/data/income-saving/personal-income",
  },
  {
    provider: "bea",
    seriesId: "DISPOSABLE_INCOME_M",
    titleKo: "가처분 개인소득",
    unit: "백만 달러 (연율)",
    frequency: "monthly",
    seasonal: "SA",
    category: "income",
    sourceUrl: "https://www.bea.gov/data/income-saving/personal-income",
  },
  {
    provider: "bea",
    seriesId: "PCE_LEVEL_M",
    titleKo: "개인소비지출 (PCE)",
    unit: "백만 달러 (연율)",
    frequency: "monthly",
    seasonal: "SA",
    category: "growth",
    sourceUrl: "https://www.bea.gov/data/income-saving/personal-income",
  },
  {
    provider: "bea",
    seriesId: "SAVING_RATE_M",
    titleKo: "개인저축률 (가처분소득 대비)",
    unit: "%",
    frequency: "monthly",
    seasonal: "SA",
    category: "income",
    sourceUrl: "https://www.bea.gov/data/income-saving/personal-income",
  },
  // BEA Table 1.1.2 (T10102): contributions to percent change in real GDP,
  // percentage points at an annual rate. Components sum to GDP growth
  // (within rounding) — the analysis layer checks that identity.
  ...[
    ["GDP_CONTRIB_PCE_Q", "GDP 성장 기여도: 개인소비지출"],
    ["GDP_CONTRIB_INVEST_Q", "GDP 성장 기여도: 민간 국내투자"],
    ["GDP_CONTRIB_STRUCTURES_Q", "GDP 성장 기여도: 비주거 구조물투자"],
    ["GDP_CONTRIB_EQUIP_Q", "GDP 성장 기여도: 설비투자"],
    ["GDP_CONTRIB_IP_Q", "GDP 성장 기여도: 지식재산생산물"],
    ["GDP_CONTRIB_RESIDENTIAL_Q", "GDP 성장 기여도: 주거투자"],
    ["GDP_CONTRIB_INVENTORY_Q", "GDP 성장 기여도: 재고 변화"],
    ["GDP_CONTRIB_NETEXPORT_Q", "GDP 성장 기여도: 순수출"],
    ["GDP_CONTRIB_GOV_Q", "GDP 성장 기여도: 정부지출·투자"],
  ].map(([seriesId, titleKo]) => ({
    provider: "bea" as const,
    seriesId: seriesId as string,
    titleKo: titleKo as string,
    unit: "%p (연율)",
    frequency: "quarterly" as const,
    seasonal: "SA" as const,
    category: "growth",
    sourceUrl: "https://www.bea.gov/data/gdp/gross-domestic-product",
  })),
  // BEA 추가 시리즈 (표·행은 실호출 lineDescription으로 검증)
  ...[
    ["INVEST_GROWTH_Q", "민간 국내투자 증가율 (분기, 연율)", "%", "quarterly"],
    ["EXPORT_GROWTH_Q", "수출 증가율 (분기, 연율)", "%", "quarterly"],
    ["IMPORT_GROWTH_Q", "수입 증가율 (분기, 연율)", "%", "quarterly"],
    ["GOV_GROWTH_Q", "정부지출·투자 증가율 (분기, 연율)", "%", "quarterly"],
    ["NOMINAL_GDP_GROWTH_Q", "명목 GDP 증가율 (분기, 연율)", "%", "quarterly"],
    ["GDP_CONTRIB_EXPORT_Q", "GDP 성장 기여도: 수출", "%p (연율)", "quarterly"],
    ["GDP_CONTRIB_IMPORT_Q", "GDP 성장 기여도: 수입", "%p (연율)", "quarterly"],
    ["GDP_GROWTH_A", "실질 GDP 성장률 (연간)", "%", "annual"],
    ["PCE_GROWTH_A", "실질 개인소비지출 증가율 (연간)", "%", "annual"],
  ].map(([seriesId, titleKo, unit, frequency]) => ({
    provider: "bea" as const,
    seriesId: seriesId as string,
    titleKo: titleKo as string,
    unit: unit as string,
    frequency: frequency as "quarterly" | "annual",
    seasonal: "SA" as const,
    category: "growth",
    sourceUrl: "https://www.bea.gov/data/gdp/gross-domestic-product",
  })),
];


// --- Series metadata for the data-quality catalog ---
// Meaning, annualization, revision behavior and release-date availability
// per series. Annualized = the stored value itself is expressed at an
// annual rate (SAAR or a market yield quote); derived growth rates are
// computed and labeled in the analysis layer, never stored as observations.
export interface SeriesMeta {
  meaningKo: string;
  annualized: boolean;
  revisionNote: string;
  releaseNote: string;
  tableRef: string | null;
}

const FRED_RELEASE =
  "관측일과 발표일(vintage 시작일, realtime_start)을 구분해 저장합니다. 기존 저장분은 다음 FRED 수집부터 발표일이 채워집니다.";
const BEA_RELEASE =
  "BEA API는 관측별 발표일을 제공하지 않아 발표일은 미기록입니다. 관측기간과 수집 시각만 구분해 표시합니다.";
const BLS_RELEASE =
  "BLS 공개 API는 관측별 발표일을 제공하지 않아 발표일은 미기록입니다. 관측월과 수집 시각만 구분해 표시합니다.";
const TREASURY_RELEASE =
  "재무부 FiscalData는 기준일(record_date) 자체가 확정 잔액일입니다. 별도 발표일은 제공되지 않아 관측일과 수집 시각만 구분해 표시합니다.";

export function seriesMeta(def: SeriesDef): SeriesMeta {
  const pk = seriesPk(def);
  const specific: Record<string, Partial<SeriesMeta>> = {
    "bls:CUSR0000SA0": { meaningKo: "도시 소비자 전체의 재화·서비스 가격 수준. 전년동월비/전월비는 지수에서 계산합니다.", revisionNote: "계절조정 지수는 매년 계절요인 재계산으로 과거 5년치가 수정될 수 있습니다." },
    "bls:CUSR0000SA0L1E": { meaningKo: "식품·에너지를 제외한 소비자물가. 기조 인플레이션 판단에 씁니다.", revisionNote: "계절조정 지수는 매년 계절요인 재계산으로 수정될 수 있습니다." },
    "bls:WPSFD49207": { meaningKo: "국내 생산자가 받는 최종수요 가격. 소비자물가의 선행 신호로 봅니다.", revisionNote: "발표 후 4개월간 수정될 수 있습니다." },
    "bls:LNS14000000": { meaningKo: "경제활동인구 중 실업자 비율.", revisionNote: "연간 인구통제·계절요인 갱신으로 수정될 수 있습니다." },
    "bls:LNS11300000": { meaningKo: "16세 이상 인구 중 취업자·구직자 비율.", revisionNote: "연간 인구통제 갱신으로 수정될 수 있습니다." },
    "bls:CES0000000001": { meaningKo: "비농업 사업체 고용 수준. 전월 대비 증감이 핵심입니다.", revisionNote: "익월·익익월 수정과 연간 벤치마크 수정이 있습니다." },
    "bls:CES0500000003": { meaningKo: "민간 비농업 근로자 시간당 평균임금.", revisionNote: "고용 수준과 함께 수정될 수 있습니다." },
    "fred:DFF": { meaningKo: "연방기금 실효금리(일별). FOMC 목표범위 안에서의 실제 거래 금리입니다.", annualized: true, revisionNote: "뉴욕 연은 발표값으로 통상 수정되지 않습니다." },
    "fred:VIXCLS": { meaningKo: "S&P 500 옵션에서 도출한 30일 기대 변동성.", revisionNote: "Cboe 발표 종가로 통상 수정되지 않습니다." },
    "fred:NFCI": { meaningKo: "105개 금융지표의 주성분 지수(1971년~). 0보다 크면 평균보다 긴축적입니다. ICE BofA OAS와 다른 지표라 하나의 시계열로 병합하지 않습니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:NFCICREDIT": { meaningKo: "NFCI의 신용 하위지수(1971년~). 신용시장 여건만 분리한 성분으로, 전체 NFCI와 같은 지수가 아닙니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:NFCIRISK": { meaningKo: "NFCI의 위험 하위지수(1971년~). 변동성·위험선호 성분입니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:NFCILEVERAGE": { meaningKo: "NFCI의 레버리지 하위지수(1971년~). 부채·레버리지 성분입니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:ANFCI": { meaningKo: "경기·인플레이션 요인으로 설명되는 부분을 제거한 조정 NFCI(1971년~). NFCI 자체와 구분합니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:BAA10Y": { meaningKo: "무디스 Baa 회사채 수익률에서 국채 10년물 수익률을 뺀 스프레드(일별, 1986년~). ICE BofA OAS(옵션조정, 약 3년)와 산출 방식이 달라 병합하지 않습니다.", revisionNote: "무디스·재무부 원자료 수정 시 과거치가 바뀔 수 있습니다." },
    "fred:BAA10YM": { meaningKo: "무디스 Baa-국채 10년 스프레드의 월별 시리즈(1953년~). 일별 BAA10Y와 같은 개념의 다른 빈도이며, 장기 국면 비교의 기준입니다.", revisionNote: "무디스·재무부 원자료 수정 시 과거치가 바뀔 수 있습니다." },
    "fred:BAMLH0A0HYM2": { meaningKo: "하이일드 회사채의 국채 대비 옵션조정 스프레드. FRED 공개 범위는 최근 약 3년으로 제한됩니다(2026년 4월부터 3년만 포함한다는 제공처 공지). 장기 비교는 BAA10YM·NFCI 등 실제 확보 지표로 합니다.", revisionNote: "ICE BofA 산출값으로 FRED에서 과거치가 조정될 수 있습니다." },
    "fred:BAMLC0A0CM": { meaningKo: "투자등급 회사채의 국채 대비 옵션조정 스프레드. FRED 공개 범위는 최근 약 3년으로 제한됩니다.", revisionNote: "ICE BofA 산출값으로 과거치가 조정될 수 있습니다." },
    "fred:CCSA": { meaningKo: "이미 실업수당을 신청한 뒤 계속 청구를 유지하는 인원(1967년~). 신규 청구(ICSA)와 달리 실업 지속을 보여줍니다.", revisionNote: "계절요인 재계산으로 수정될 수 있습니다." },
    "fred:LNS12300060": { meaningKo: "25~54세 핵심연령 고용률(1948년~). 고령화 영향을 덜 받아 노동시장 긴축도를 봅니다.", revisionNote: "연간 인구통제 갱신으로 수정될 수 있습니다." },
    "fred:CFNAI": { meaningKo: "85개 지표의 가중평균 전국활동지수(1967년~). 0은 추세 성장, 음수는 평균 이하 성장입니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:DGORDER": { meaningKo: "내구재 제조업체 신규수주액(1992년~). 기업 설비투자 수요의 선행 신호입니다.", revisionNote: "센서스국 수정·연간 벤치마크로 바뀔 수 있습니다." },
    "fred:TOTALSL": { meaningKo: "소비자신용 전체 잔액(1943년~). 주택담보대출은 포함되지 않습니다.", revisionNote: "연준 G.19 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:TDSP": { meaningKo: "가계가 소득에서 부채상환에 쓰는 비율(2005년~). 잔액 수준과 다른 부담 지표입니다.", revisionNote: "연준 산출 방식·원자료 수정 시 바뀔 수 있습니다." },
    "fred:MORTGAGE30US": { meaningKo: "프레디맥 30년 고정 모기지 평균금리(1971년~). 2022년 11월 조사 방식이 변경됐습니다.", revisionNote: "조사 방식 변경 구간은 정의 변경으로 표시합니다." },
    "fred:MSPUS": { meaningKo: "신규주택 중간 판매가격(1963년~). 기존주택 가격·케이스-실러 지수와 다른 지표입니다.", revisionNote: "센서스국 수정으로 바뀔 수 있습니다." },
    "fred:TOTLL": { meaningKo: "상업은행 대출·리스 잔액(1973년~). 은행 신용 공급의 규모입니다.", revisionNote: "연준 H.8 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:BUSLOANS": { meaningKo: "상업은행 기업대출(C&I) 잔액(1947년~). 전체 대출(TOTLL)의 부분집합입니다.", revisionNote: "연준 H.8 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:DRALACBS": { meaningKo: "상업은행 전체 대출 연체율(1985년~). 신용 건전성의 후행 지표입니다.", revisionNote: "연준 산출 수정 시 바뀔 수 있습니다." },
    "fred:FYFSD": { meaningKo: "연방정부 회계연도 재정수지(1901년~). 음수는 적자입니다. 일별 총부채 잔액과 다른 흐름 지표입니다.", revisionNote: "OMB·재무부 확정치로 갱신됩니다." },
    "fred:GFDEGDQ188S": { meaningKo: "연방 총 공공부채를 GDP로 나눈 비율(1966년~). 부채 수준을 경제 규모와 비교합니다.", revisionNote: "GDP 수정 시 과거 비율이 바뀔 수 있습니다." },
    "fred:BOPGSTB": { meaningKo: "상품·서비스 무역수지(1992년~). 음수는 무역적자입니다.", revisionNote: "센서스·BEA 수정으로 바뀔 수 있습니다." },
    "fred:OPHNFB": { meaningKo: "비농업 부문 시간당 산출 지수(1947년~). 수준 지수이며 증가율은 별도 계산합니다.", revisionNote: "BLS 벤치마크 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:ULCNFB": { meaningKo: "비농업 단위노동비용 지수(1947년~). 임금과 생산성의 조합입니다.", revisionNote: "BLS 벤치마크 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:PNFI": { meaningKo: "민간 비주거 고정투자 수준(1947년~, 연율). 구조물·설비·지식재산 투자의 합계 수준입니다.", revisionNote: "BEA 수정 주기에 따라 과거치가 바뀔 수 있습니다." },
    "fred:STLFSI4": { meaningKo: "18개 금리·스프레드·변동성 지표의 금융스트레스 지수. 0이 정상 수준입니다.", revisionNote: "구성지표 수정에 따라 과거치가 바뀔 수 있습니다." },
    "fred:DTWEXBGS": { meaningKo: "교역가중 달러 가치(명목, 광의). 상승은 달러 강세입니다.", revisionNote: "연준 산출값으로 소폭 수정될 수 있습니다." },
    "fred:DEXKOUS": { meaningKo: "달러당 원화 환율(연준 H.10 정오 고시). 상승은 원화 약세입니다.", revisionNote: "통상 수정되지 않습니다." },
    "fred:DEXJPUS": { meaningKo: "달러당 엔화 환율(연준 H.10).", revisionNote: "통상 수정되지 않습니다." },
    "fred:DCOILWTICO": { meaningKo: "WTI 원유 현물가격(쿠싱).", revisionNote: "EIA 발표값으로 소폭 수정될 수 있습니다." },
    "fred:WALCL": { meaningKo: "연준 대차대조표 총자산. 양적완화·긴축의 규모를 보여줍니다.", revisionNote: "H.4.1 발표 후 소폭 수정될 수 있습니다." },
    "fred:M2SL": { meaningKo: "현금·예금·MMF 등을 포함한 광의 통화량.", revisionNote: "연준 H.6 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:ICSA": { meaningKo: "주간 신규 실업수당 청구 건수(계절조정). 고용의 고빈도 신호입니다.", revisionNote: "계절요인 재계산으로 수정될 수 있습니다." },
    "fred:INDPRO": { meaningKo: "제조업·광업·유틸리티 생산량 지수.", revisionNote: "연준 G.17 연간 수정으로 과거치가 바뀔 수 있습니다." },
    "fred:RSAFS": { meaningKo: "소매·음식서비스 매출액(명목).", revisionNote: "센서스국 수정·연간 벤치마크로 바뀔 수 있습니다." },
    "fred:HOUST": { meaningKo: "신규 민간주택 착공 호수(연율 환산).", annualized: true, revisionNote: "센서스국 수정으로 바뀔 수 있습니다." },
    "fred:UMCSENT": { meaningKo: "미시간대 소비자심리지수(예비치 포함).", revisionNote: "예비치가 확정치로 수정됩니다." },
    "fred:GDPC1": { meaningKo: "실질 GDP 수준(연쇄달러, 연율). 성장률과 구분되는 수준 지표입니다.", annualized: true, revisionNote: "BEA GDP 수정(속보·잠정·확정, 연간·종합수정)을 그대로 반영합니다." },
    "treasury:TOTAL_PUBLIC_DEBT": { meaningKo: "연방정부 총 공공부채 잔액(공공 보유분+정부 내 보유분).", revisionNote: "재무부 일별 확정값으로 통상 수정되지 않습니다." },
    "bea:GDP_GROWTH_Q": { meaningKo: "실질 GDP의 전분기 대비 증가율(연율).", annualized: true, tableRef: "NIPA 표 1.1.1 (T10101) 1행", revisionNote: "속보·잠정·확정 추정과 연간·종합수정으로 과거치가 바뀝니다." },
    "bea:PCE_GROWTH_Q": { meaningKo: "실질 개인소비지출의 전분기 대비 증가율(연율).", annualized: true, tableRef: "NIPA 표 1.1.1 (T10101) 2행", revisionNote: "GDP와 같은 수정 주기를 따릅니다." },
    "bea:PCE_PRICE_M": { meaningKo: "개인소비지출 가격지수. 연준이 중시하는 물가 지표의 원자료입니다.", tableRef: "NIPA 표 2.8.4 (T20804) 1행", revisionNote: "월별 수정과 연간 수정으로 과거 지수가 바뀔 수 있습니다." },
    "bea:CORE_PCE_PRICE_M": { meaningKo: "식품·에너지를 제외한 PCE 가격지수.", tableRef: "NIPA 표 2.8.4 (T20804) 25행", revisionNote: "월별·연간 수정으로 과거 지수가 바뀔 수 있습니다." },
    "bea:PERSONAL_INCOME_M": { meaningKo: "개인소득 수준(연율 환산 명목).", annualized: true, tableRef: "NIPA 표 2.6.0 (T20600) 1행", revisionNote: "월별·연간 수정으로 바뀔 수 있습니다." },
    "bea:DISPOSABLE_INCOME_M": { meaningKo: "세후 가처분 개인소득 수준(연율 환산 명목).", annualized: true, tableRef: "NIPA 표 2.6.0 (T20600) 27행", revisionNote: "월별·연간 수정으로 바뀔 수 있습니다." },
    "bea:PCE_LEVEL_M": { meaningKo: "개인소비지출 수준(연율 환산 명목).", annualized: true, tableRef: "NIPA 표 2.6.0 (T20600) 29행", revisionNote: "월별·연간 수정으로 바뀔 수 있습니다." },
    "bea:SAVING_RATE_M": { meaningKo: "개인저축을 가처분소득으로 나눈 비율.", tableRef: "NIPA 표 2.6.0 (T20600) 35행", revisionNote: "소득·소비 수정에 따라 바뀔 수 있습니다." },
    "bea:GDP_CONTRIB_STRUCTURES_Q": { meaningKo: "비주거 구조물투자가 실질 GDP 성장률에 기여한 정도(%p, 연율). 민간 국내투자 세부 합계에서 누락되기 쉬운 구성요소입니다.", tableRef: "NIPA 표 1.1.2 (T10102) 10행", revisionNote: "BEA GDP 수정 주기에 따라 과거치가 바뀔 수 있습니다." },
  };
  const isYield = /^DGS|^DFII/.test(def.seriesId);
  const isSpread = /^T10Y/.test(def.seriesId);
  const base: SeriesMeta = {
    meaningKo: isYield
      ? "해당 만기 미국 국채의 시장수익률(연율 표기). 물가연동국채(DFII)는 실질수익률입니다."
      : def.seriesId === "T10YIE"
        ? "명목 10년물 수익률에서 실질 10년물 수익률을 뺀 시장 내재 기대인플레이션입니다."
        : isSpread
          ? "장기-단기 국채 수익률 차이. 음수면 수익률곡선 역전입니다."
          : def.provider === "bea" && def.seriesId.startsWith("GDP_CONTRIB")
            ? "해당 구성요소가 실질 GDP 성장률에 기여한 정도(%p, 연율). 주요 구성요소와 세부 구성요소의 합을 각각 원자료 총계와 대조합니다."
            : def.titleKo,
    annualized: isYield || def.seriesId === "T10YIE" || def.seriesId.startsWith("GDP_CONTRIB"),
    revisionNote:
      def.provider === "fred"
        ? "원자료 기관의 수정이 FRED에 반영되면 과거 관측값이 바뀔 수 있습니다. 이 Space는 최신 빈티지만 저장합니다."
        : def.provider === "bea"
          ? "BEA 수정 주기에 따라 과거치가 바뀔 수 있습니다. 이 Space는 최신 빈티지만 저장합니다."
          : "발표 기관의 수정으로 과거치가 바뀔 수 있습니다.",
    releaseNote:
      def.provider === "fred"
        ? FRED_RELEASE
        : def.provider === "bea"
          ? BEA_RELEASE
          : def.provider === "treasury"
            ? TREASURY_RELEASE
            : BLS_RELEASE,
    tableRef: def.provider === "bea" && def.seriesId.startsWith("GDP_CONTRIB") ? "NIPA 표 1.1.2 (T10102)" : null,
  };
  return { ...base, ...(specific[pk] ?? {}) };
}

// BEA NIPA table/line for each catalog series, verified by live API calls:
// T10101 percent change in real GDP/PCE, T10102 GDP contributions,
// T20804 PCE price indexes,
// T20600 personal income and its disposition.
export const BEA_SERIES_LINES: Record<string, { tableName: "T10101" | "T10102" | "T20804" | "T20600"; lineNumber: string }> = {
  GDP_GROWTH_Q: { tableName: "T10101", lineNumber: "1" },
  PCE_GROWTH_Q: { tableName: "T10101", lineNumber: "2" },
  PCE_PRICE_M: { tableName: "T20804", lineNumber: "1" },
  CORE_PCE_PRICE_M: { tableName: "T20804", lineNumber: "25" },
  PERSONAL_INCOME_M: { tableName: "T20600", lineNumber: "1" },
  DISPOSABLE_INCOME_M: { tableName: "T20600", lineNumber: "27" },
  PCE_LEVEL_M: { tableName: "T20600", lineNumber: "29" },
  SAVING_RATE_M: { tableName: "T20600", lineNumber: "35" },
  // Table 1.1.2 line numbers (contributions, percentage points at annual rates)
  GDP_CONTRIB_PCE_Q: { tableName: "T10102", lineNumber: "2" },
  GDP_CONTRIB_INVEST_Q: { tableName: "T10102", lineNumber: "7" },
  GDP_CONTRIB_STRUCTURES_Q: { tableName: "T10102", lineNumber: "10" },
  GDP_CONTRIB_EQUIP_Q: { tableName: "T10102", lineNumber: "11" },
  GDP_CONTRIB_IP_Q: { tableName: "T10102", lineNumber: "12" },
  GDP_CONTRIB_RESIDENTIAL_Q: { tableName: "T10102", lineNumber: "13" },
  GDP_CONTRIB_INVENTORY_Q: { tableName: "T10102", lineNumber: "14" },
  GDP_CONTRIB_NETEXPORT_Q: { tableName: "T10102", lineNumber: "15" },
  GDP_CONTRIB_GOV_Q: { tableName: "T10102", lineNumber: "22" },
  INVEST_GROWTH_Q: { tableName: "T10101", lineNumber: "7" },
  EXPORT_GROWTH_Q: { tableName: "T10101", lineNumber: "16" },
  IMPORT_GROWTH_Q: { tableName: "T10101", lineNumber: "19" },
  GOV_GROWTH_Q: { tableName: "T10101", lineNumber: "22" },
  NOMINAL_GDP_GROWTH_Q: { tableName: "T10101", lineNumber: "27" },
  GDP_CONTRIB_EXPORT_Q: { tableName: "T10102", lineNumber: "16" },
  GDP_CONTRIB_IMPORT_Q: { tableName: "T10102", lineNumber: "19" },
  GDP_GROWTH_A: { tableName: "T10101", lineNumber: "1" },
  PCE_GROWTH_A: { tableName: "T10101", lineNumber: "2" },
};

export const seriesPk = (def: SeriesDef) => `${def.provider}:${def.seriesId}`;

// V1.2 economic-domain classification. Every catalog series belongs to
// exactly one domain; near-duplicate meanings (same concept from two
// providers, daily vs monthly, level vs ratio) stay separate series and
// carry a duplicateNote explaining the distinction instead of merging.
export const SERIES_DOMAINS: { id: string; labelKo: string }[] = [
  { id: "labor", labelKo: "노동시장" },
  { id: "business", labelKo: "기업활동" },
  { id: "household", labelKo: "가계소비·신용" },
  { id: "housing", labelKo: "부동산" },
  { id: "banking", labelKo: "은행·금융중개" },
  { id: "fiscal", labelKo: "재정정책" },
  { id: "trade", labelKo: "국제무역" },
  { id: "productivity", labelKo: "생산성" },
  { id: "investment", labelKo: "산업별 투자·기업이익" },
  { id: "risk", labelKo: "금융시장 위험" },
  { id: "rates", labelKo: "금리·통화정책" },
  { id: "prices", labelKo: "물가" },
  { id: "growth", labelKo: "성장·경기순환" },
  { id: "external", labelKo: "외환·원자재" },
  { id: "liquidity", labelKo: "유동성" },
];

const DOMAIN_BY_CATEGORY: Record<string, string> = {
  labor: "labor",
  business: "business",
  "household-credit": "household",
  income: "household",
  sentiment: "household",
  housing: "housing",
  banking: "banking",
  fiscal: "fiscal",
  trade: "trade",
  productivity: "productivity",
  investment: "investment",
  credit: "risk",
  risk: "risk",
  index: "risk",
  rates: "rates",
  prices: "prices",
  growth: "growth",
  cycle: "growth",
  fx: "external",
  commodity: "external",
  liquidity: "liquidity",
};

const DOMAIN_OVERRIDES: Record<string, string> = {
  "fred:CP": "investment",
  "fred:HOUST": "housing",
  "fred:RSAFS": "household",
  "fred:PCEC96": "household",
  "bea:PCE_GROWTH_Q": "household",
  "bea:PCE_LEVEL_M": "household",
  "bea:PCE_GROWTH_A": "household",
  "fred:INDPRO": "business",
  "fred:TCU": "business",
  "bea:INVEST_GROWTH_Q": "investment",
  "bea:EXPORT_GROWTH_Q": "trade",
  "bea:IMPORT_GROWTH_Q": "trade",
  "bea:GDP_CONTRIB_EXPORT_Q": "trade",
  "bea:GDP_CONTRIB_IMPORT_Q": "trade",
  "bea:GDP_CONTRIB_NETEXPORT_Q": "trade",
  "bea:GOV_GROWTH_Q": "fiscal",
  "bea:GDP_CONTRIB_GOV_Q": "fiscal",
};

const DUPLICATE_NOTES: Record<string, string> = {
  "fred:CPIAUCSL": "BLS CPI(CUSR0000SA0)와 같은 개념의 FRED 재배포입니다. 원자료는 BLS를 기준으로 봅니다.",
  "bls:CUSR0000SA0": "FRED CPIAUCSL과 같은 개념입니다. BLS 원자료를 기준으로 봅니다.",
  "fred:CPILFESL": "BLS 근원 CPI(CUSR0000SA0L1E)와 같은 개념의 FRED 재배포입니다.",
  "fred:PCEPI": "BEA PCE 가격지수(PCE_PRICE_M)와 같은 개념의 FRED 재배포입니다.",
  "fred:PCEPILFE": "BEA 근원 PCE 가격지수(CORE_PCE_PRICE_M)와 같은 개념의 FRED 재배포입니다.",
  "fred:PAYEMS": "BLS 비농업 고용(CES0000000001)과 같은 개념의 FRED 재배포입니다.",
  "fred:UNRATE": "BLS 실업률(LNS14000000)과 같은 개념의 FRED 재배포입니다.",
  "fred:CIVPART": "BLS 참가율(LNS11300000)과 같은 개념의 FRED 재배포입니다.",
  "fred:PSAVERT": "BEA 개인저축률(SAVING_RATE_M)과 같은 개념의 FRED 재배포입니다.",
  "fred:BAA10Y": "월별 BAA10YM과 같은 개념의 일별 빈도입니다. 빈도가 달라 한 시계열로 합치지 않습니다.",
  "fred:BAA10YM": "일별 BAA10Y와 같은 개념의 월별 빈도입니다. 1953년부터 있어 장기 비교에 씁니다.",
  "fred:NFCI": "하위지수(NFCICREDIT·NFCIRISK·NFCILEVERAGE)와 조정 지수(ANFCI)는 성분이 달라 별도 시리즈입니다.",
  "fred:ANFCI": "NFCI에서 경기·인플레이션 요인을 제거한 조정 지수입니다. NFCI와 병합하지 않습니다.",
  "fred:BAMLH0A0HYM2": "ICE BofA OAS는 약 3년만 공개됩니다. Baa 스프레드·NFCI와 산출 방식이 달라 병합하지 않습니다.",
  "fred:BAMLC0A0CM": "ICE BofA OAS는 약 3년만 공개됩니다. 다른 신용 지표와 병합하지 않습니다.",
  "fred:DAAA": "수익률 수준입니다. 스프레드(BAA10Y 등)와 구분합니다.",
  "fred:DBAA": "수익률 수준입니다. BAA10Y는 이 값에서 국채 10년물을 뺀 스프레드입니다.",
  "fred:FEDFUNDS": "DFF(일별 실효금리)의 월평균입니다. 빈도가 달라 별도 시리즈입니다.",
  "fred:GDP": "명목 GDP 수준입니다. 실질 GDP(GDPC1)·성장률(BEA)과 구분합니다.",
  "fred:GDPC1": "실질 GDP 수준입니다. BEA 성장률(%)과 구분합니다.",
  "treasury:TOTAL_PUBLIC_DEBT": "부채 잔액 수준입니다. GDP 대비 비율(GFDEGDQ188S)·재정수지(FYFSD)와 구분합니다.",
  "fred:GFDEGDQ188S": "부채/GDP 비율입니다. 잔액 수준과 구분합니다.",
  "fred:TOTLL": "전체 대출 잔액입니다. 기업대출(BUSLOANS)은 그 부분집합입니다.",
  "fred:BUSLOANS": "전체 대출(TOTLL)의 부분집합인 기업대출입니다.",
};

export function seriesDomain(def: SeriesDef): { domain: string; domainKo: string; duplicateNote: string | null } {
  const pk = seriesPk(def);
  const domain = DOMAIN_OVERRIDES[pk] ?? DOMAIN_BY_CATEGORY[def.category] ?? "growth";
  return {
    domain,
    domainKo: SERIES_DOMAINS.find((d) => d.id === domain)?.labelKo ?? domain,
    duplicateNote: DUPLICATE_NOTES[pk] ?? null,
  };
}

// Series added in V1.2, for the targeted backfill scope.
export const V12_FRED_SERIES = [
  "NFCICREDIT", "NFCIRISK", "NFCILEVERAGE", "ANFCI", "BAA10Y", "BAA10YM",
  "CCSA", "LNS12300060", "CFNAI", "DGORDER", "TOTALSL", "TDSP",
  "MORTGAGE30US", "MSPUS", "TOTLL", "BUSLOANS", "DRALACBS", "FYFSD",
  "GFDEGDQ188S", "BOPGSTB", "OPHNFB", "ULCNFB", "PNFI",
];

