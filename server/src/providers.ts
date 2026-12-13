// Data providers for the Financial Intelligence Space.
//
// Every provider is an independent collector with the same contract:
// fetch from the official source, structure, store, and report
// {endpoint, httpStatus, itemCount}. The runner (runProvider) wraps each
// collector with logging, attempt/success timestamps, retry with
// exponential backoff, an in-flight guard, and a short cache window.
// A failed run never deletes stored rows — the last good data stays and
// the failure is recorded in provider_logs / provider_status.

import type { Ctx } from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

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
    descriptionKo: "ETF·개별 종목의 상장 이후 일봉 시가·고가·저가·종가·거래량. 배당 조정가·총수익률은 이 제공처가 제공하지 않아 합성하지 않습니다. 지수 수준은 FRED SP500·DJIA·NASDAQCOM으로 별도 저장합니다.",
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

const UA = "FinancialIntelligenceSpace/1.0 (personal research; Muse)";

// API keys travel in request URLs for Congress.gov/BEA/FRED; they must
// never reach error messages, logs, or the client. Every endpoint that
// leaves this module passes through here first.
export function redactSecrets(value: string): string {
  return value
    .replace(/([?&](?:api_key|UserID|apiKey|key|token)=)[^&\s]+/gi, "$1***")
    .replace(/(Authorization:\s*\S+\s+)\S+/gi, "$1***")
    .replace(/hsurr:[^\s&"']+/g, "***");
}

export class ProviderError extends Error {
  httpStatus: number | null;
  endpoint: string;
  constructor(message: string, httpStatus: number | null, endpoint: string) {
    super(redactSecrets(message));
    this.httpStatus = httpStatus;
    this.endpoint = redactSecrets(endpoint);
  }
}

interface FetchResult {
  status: number;
  text: string;
}

// Fetch with timeout + exponential backoff on 429/5xx/network errors.
// Non-retryable HTTP errors (4xx other than 429) fail immediately.
async function fetchWithRetry(
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number; retries?: number } = {},
): Promise<FetchResult> {
  const timeoutMs = init.timeoutMs ?? 25000;
  let lastError: ProviderError | null = null;
  const maxAttempts = (init.retries ?? 2) + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 3000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: init.method ?? "GET",
        body: init.body,
        signal: controller.signal,
        headers: { "User-Agent": UA, Accept: "application/json,text/csv,text/xml,*/*", ...init.headers },
      });
      const text = await response.text();
      if (response.ok) return { status: response.status, text };
      const snippet = text.replace(/\s+/g, " ").slice(0, 180);
      lastError = new ProviderError(
        `HTTP ${response.status}${snippet ? ` — ${snippet}` : ""}`,
        response.status,
        url,
      );
      if (response.status !== 429 && response.status < 500) throw lastError;
    } catch (error) {
      if (error instanceof ProviderError) {
        if (error.httpStatus !== null && error.httpStatus !== 429 && error.httpStatus < 500) throw error;
        lastError = error;
      } else {
        const aborted = error instanceof Error && error.name === "AbortError";
        lastError = new ProviderError(
          aborted ? `요청 시간 초과 (${Math.round(timeoutMs / 1000)}초)` : `네트워크 오류: ${String(error).slice(0, 160)}`,
          null,
          url,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new ProviderError("알 수 없는 수집 오류", null, url);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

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

export interface Observation {
  periodDate: string;
  periodLabel: string;
  value: number;
  releaseDate?: string | null;
}

export async function saveSeries(ctx: Ctx, def: SeriesDef, observations: Observation[]): Promise<number> {
  if (observations.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const pk = seriesPk(def);
  // V1.1: retention is the full available history. The cap only guards
  // against a pathological payload; routine refresh windows upsert and
  // never delete older backfilled rows.
  const keep =
    def.frequency === "daily" ? 60000
    : def.frequency === "weekly" ? 12000
    : def.frequency === "monthly" ? 3000
    : def.frequency === "quarterly" ? 1200
    : 400;
  // Dedupe by period: identical repeats collapse; conflicting values for
  // the same period are a data-quality error, never silently overwritten.
  const byPeriod = new Map<string, Observation>();
  for (const obs of observations) {
    const prior = byPeriod.get(obs.periodDate);
    if (prior && prior.value !== obs.value) {
      throw new Error(`${def.provider}:${def.seriesId} ${obs.periodDate}에 서로 다른 값 ${prior.value}와 ${obs.value}가 중복 수집됐습니다.`);
    }
    byPeriod.set(obs.periodDate, obs);
  }
  const trimmed = [...byPeriod.values()].sort((a, b) => a.periodDate.localeCompare(b.periodDate)).slice(-keep);
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.indicatorSeries)
      .values({
        id: pk,
        provider: def.provider,
        seriesId: def.seriesId,
        titleKo: def.titleKo,
        unit: def.unit,
        frequency: def.frequency,
        seasonal: def.seasonal,
        category: def.category,
        sourceUrl: def.sourceUrl,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.indicatorSeries.id,
        set: { titleKo: def.titleKo, unit: def.unit, updatedAt: now },
      }),
  ];
  // Chunked upserts keep each statement modest.
  for (let i = 0; i < trimmed.length; i += 100) {
    statements.push(
      db
        .insert(schema.indicatorObservations)
        .values(
          trimmed.slice(i, i + 100).map((o) => ({
            seriesPk: pk,
            periodDate: o.periodDate,
            periodLabel: o.periodLabel,
            value: o.value,
            releaseDate: o.releaseDate ?? null,
            fetchedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [schema.indicatorObservations.seriesPk, schema.indicatorObservations.periodDate],
          set: {
            value: sql`excluded.value`,
            periodLabel: sql`excluded.period_label`,
            releaseDate: sql`excluded.release_date`,
            fetchedAt: now,
          },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return trimmed.length;
}

// --- Collectors. Each returns the evidence the runner logs. ---

interface CollectResult {
  endpoint: string;
  httpStatus: number | null;
  itemCount: number;
}

async function collectBlsWindow(
  ctx: Ctx,
  startYear: number,
  endYear: number,
): Promise<{ total: number; status: number; perSeries: Record<string, number> }> {
  const defs = SERIES_CATALOG.filter((d) => d.provider === "bls");
  const endpoint = "https://api.bls.gov/publicAPI/v2/timeseries/data/";
  const { status, text } = await fetchWithRetry(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seriesid: defs.map((d) => d.seriesId),
      startyear: String(startYear),
      endyear: String(endYear),
    }),
    timeoutMs: 60000,
  });
  const payload: unknown = JSON.parse(text);
  if (!isRecord(payload) || payload.status !== "REQUEST_SUCCEEDED") {
    const message = isRecord(payload) && Array.isArray(payload.message) ? payload.message.join(" ") : "BLS 응답 오류";
    throw new ProviderError(`BLS: ${message}`.slice(0, 240), status, endpoint);
  }
  const results = isRecord(payload.Results) ? payload.Results : null;
  const seriesList = results && Array.isArray(results.series) ? results.series : [];
  let total = 0;
  const perSeries: Record<string, number> = {};
  for (const entry of seriesList) {
    if (!isRecord(entry)) continue;
    const def = defs.find((d) => d.seriesId === entry.seriesID);
    if (!def || !Array.isArray(entry.data)) continue;
    const observations: Observation[] = [];
    for (const row of entry.data) {
      if (!isRecord(row)) continue;
      const period = asString(row.period);
      const rowYear = asString(row.year);
      const value = asNumber(row.value);
      // Monthly periods M01..M12; M13 is the annual average — excluded so a
      // yearly mean never masquerades as a monthly observation.
      if (!period || !rowYear || value === null || !/^M(0[1-9]|1[0-2])$/.test(period)) continue;
      const month = period.slice(1);
      observations.push({
        periodDate: `${rowYear}-${month}-01`,
        periodLabel: `${rowYear}-${month}`,
        value,
      });
    }
    if (observations.length > 0) {
      const saved = await saveSeries(ctx, def, observations);
      perSeries[def.seriesId] = saved;
      total += saved;
    }
  }
  return { total, status, perSeries };
}

async function collectBls(ctx: Ctx): Promise<CollectResult> {
  const endpoint = "https://api.bls.gov/publicAPI/v2/timeseries/data/";
  const year = new Date().getUTCFullYear();
  // Routine refresh covers the recent revision window; the full history
  // is backfilled in 10-year chunks (the unregistered BLS API limit per
  // request) by collectBlsBackfill. Upserts preserve older rows.
  const { total, status } = await collectBlsWindow(ctx, year - 6, year);
  if (total === 0) throw new ProviderError("BLS가 관측값을 반환하지 않았습니다.", status, endpoint);
  return { endpoint, httpStatus: status, itemCount: total };
}

// Full-history BLS backfill: 10-year windows from 1913 (CPI start) to
// today. Each window is one API call carrying every catalog series;
// series that did not exist yet simply return no rows for that window.
export async function collectBlsBackfill(
  ctx: Ctx,
  onChunk?: (chunk: string, saved: number) => Promise<void>,
  skipChunks: Set<string> = new Set(),
): Promise<{ total: number; chunks: string[]; failures: string[] }> {
  const year = new Date().getUTCFullYear();
  const chunks: string[] = [];
  const failures: string[] = [];
  let total = 0;
  for (let start = 1913; start <= year; start += 10) {
    const end = Math.min(start + 9, year);
    const label = `${start}-${end}`;
    if (skipChunks.has(label)) {
      chunks.push(label);
      continue;
    }
    try {
      const { total: saved } = await collectBlsWindow(ctx, start, end);
      total += saved;
      chunks.push(label);
      if (onChunk) await onChunk(label, saved);
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
    }
    // Unregistered BLS limit is 25 queries/day; stay polite between calls.
    await new Promise((r) => setTimeout(r, 400));
  }
  return { total, chunks, failures };
}

async function collectTreasury(ctx: Ctx): Promise<CollectResult> {
  // Debt to the Penny is daily from 1993; paginate the full history
  // instead of the old 1,500-row window (the shortfall was our page
  // size, not a provider limit).
  const base =
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=10000&fields=record_date,tot_pub_debt_out_amt";
  const observations: Observation[] = [];
  let url: string | null = base;
  let status: number | null = null;
  let pages = 0;
  while (url && pages < 5) {
    const result: FetchResult = await fetchWithRetry(url, { timeoutMs: 60000 });
    status = result.status;
    pages += 1;
    const payload: unknown = JSON.parse(result.text);
    const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const date = asString(row.record_date);
      const value = asNumber(row.tot_pub_debt_out_amt);
      if (!date || value === null) continue;
      observations.push({ periodDate: date, periodLabel: date, value });
    }
    const links = isRecord(payload) && isRecord(payload.links) ? payload.links : null;
    const next = links ? asString(links.next) : null;
    url = next
      ? next.startsWith("http")
        ? next
        : `https://api.fiscaldata.treasury.gov${next.startsWith("/") ? "" : "/"}${next}`
      : null;
    if (rows.length === 0) break;
  }
  const def = SERIES_CATALOG.find((d) => d.provider === "treasury");
  if (!def || observations.length === 0) {
    throw new ProviderError("Treasury FiscalData가 부채 데이터를 반환하지 않았습니다.", status, base);
  }
  const total = await saveSeries(ctx, def, observations);
  return { endpoint: base, httpStatus: status, itemCount: total };
}

type PolicyKind =
  | "executive_order"
  | "rule"
  | "proposed_rule"
  | "notice"
  | "presidential"
  | "fed_monetary"
  | "fed_release"
  | "fomc"
  | "fomc_minutes"
  | "bill";

interface PolicyRow {
  provider: string;
  externalId: string;
  kind: PolicyKind;
  title: string;
  summary: string | null;
  agency: string | null;
  publishedAt: string | null;
  effectiveDate: string | null;
  commentCloseDate: string | null;
  url: string;
}

async function savePolicyEvents(ctx: Ctx, rows: PolicyRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < rows.length; i += 50) {
    statements.push(
      db
        .insert(schema.policyEvents)
        .values(rows.slice(i, i + 50).map((r) => ({ ...r, fetchedAt: now })))
        .onConflictDoUpdate({
          target: [schema.policyEvents.provider, schema.policyEvents.externalId],
          set: {
            title: sql`excluded.title`,
            summary: sql`excluded.summary`,
            agency: sql`excluded.agency`,
            publishedAt: sql`excluded.published_at`,
            effectiveDate: sql`excluded.effective_date`,
            commentCloseDate: sql`excluded.comment_close_date`,
            url: sql`excluded.url`,
            fetchedAt: now,
          },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return rows.length;
}

async function collectFedReg(ctx: Ctx): Promise<CollectResult> {
  const fields = [
    "title", "publication_date", "type", "html_url", "abstract", "agencies",
    "document_number", "effective_on", "comments_close_on", "executive_order_number", "signing_date",
  ]
    .map((f) => `fields%5B%5D=${f}`)
    .join("&");
  const endpoint = `https://www.federalregister.gov/api/v1/documents.json?per_page=60&order=newest&${fields}`;
  const { status, text } = await fetchWithRetry(endpoint);
  const payload: unknown = JSON.parse(text);
  const results = isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
  const rows: PolicyRow[] = [];
  for (const doc of results) {
    if (!isRecord(doc)) continue;
    const title = asString(doc.title);
    const url = asString(doc.html_url);
    const docNumber = asString(doc.document_number);
    if (!title || !url || !docNumber) continue;
    const type = asString(doc.type) ?? "";
    const eoNumber = asNumber(doc.executive_order_number);
    const kind: PolicyKind =
      eoNumber !== null
        ? "executive_order"
        : type === "Rule"
          ? "rule"
          : type === "Proposed Rule"
            ? "proposed_rule"
            : type === "Presidential Document"
              ? "presidential"
              : "notice";
    const agencies = Array.isArray(doc.agencies)
      ? doc.agencies
          .map((a) => (isRecord(a) ? asString(a.name) : null))
          .filter((a): a is string => a !== null)
      : [];
    rows.push({
      provider: "fedreg",
      externalId: docNumber,
      kind,
      title: eoNumber !== null ? `행정명령 ${eoNumber}: ${title}` : title,
      summary: asString(doc.abstract)?.slice(0, 600) ?? null,
      agency: agencies.join(", ") || null,
      publishedAt: asString(doc.publication_date),
      effectiveDate: asString(doc.effective_on),
      commentCloseDate: asString(doc.comments_close_on),
      url,
    });
  }
  if (rows.length === 0) throw new ProviderError("Federal Register가 문서를 반환하지 않았습니다.", status, endpoint);
  const total = await savePolicyEvents(ctx, rows);
  return { endpoint, httpStatus: status, itemCount: total };
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRss(xml: string, kind: PolicyKind): PolicyRow[] {
  const rows: PolicyRow[] = [];
  const items = xml.split(/<item>/i).slice(1);
  for (const item of items) {
    const pick = (tag: string) => {
      const match = item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
      return match?.[1] ? decodeXml(match[1]) : null;
    };
    const title = pick("title");
    const link = pick("link");
    if (!title || !link) continue;
    const pubDate = pick("pubDate");
    const parsed = pubDate ? new Date(pubDate) : null;
    rows.push({
      provider: "fedrss",
      externalId: link,
      kind,
      title,
      summary: pick("description")?.slice(0, 600) ?? null,
      agency: "Federal Reserve Board",
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : pubDate,
      effectiveDate: null,
      commentCloseDate: null,
      url: link,
    });
  }
  return rows;
}

const MONTHS: Record<string, number> = {
  January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
  July: 7, August: 8, September: 9, October: 10, November: 11, December: 12,
};

async function collectFedRss(ctx: Ctx): Promise<CollectResult> {
  const monetaryUrl = "https://www.federalreserve.gov/feeds/press_monetary.xml";
  const allUrl = "https://www.federalreserve.gov/feeds/press_all.xml";
  const calendarUrl = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";
  const [monetary, all] = await Promise.all([fetchWithRetry(monetaryUrl), fetchWithRetry(allUrl)]);
  const byLink = new Map<string, PolicyRow>();
  for (const row of parseRss(all.text, "fed_release")) byLink.set(row.externalId, row);
  for (const row of parseRss(monetary.text, "fed_monetary")) byLink.set(row.externalId, row);
  const rows = [...byLink.values()];

  // FOMC meeting + minutes dates from the Board's own calendar page.
  try {
    const calendar = await fetchWithRetry(calendarUrl);
    const text = decodeXml(calendar.text.replace(/<script[\s\S]*?<\/script>/gi, " "));
    const yearBlocks = text.split(/(\d{4}) FOMC Meetings/).slice(1);
    for (let i = 0; i + 1 < yearBlocks.length; i += 2) {
      const year = yearBlocks[i] ?? "";
      const block = yearBlocks[i + 1] ?? "";
      if (!/^\d{4}$/.test(year)) continue;
      const meetingRe = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2})-(\d{1,2})/g;
      let match: RegExpExecArray | null;
      while ((match = meetingRe.exec(block)) !== null) {
        const month = MONTHS[match[1] ?? ""] ?? 0;
        const startDay = match[2] ?? "";
        const endDay = match[3] ?? "";
        if (!month) continue;
        const mm = String(month).padStart(2, "0");
        const endDate = `${year}-${mm}-${endDay.padStart(2, "0")}`;
        rows.push({
          provider: "fedrss",
          externalId: `fomc-${endDate}`,
          kind: "fomc",
          title: `FOMC 회의 (${month}월 ${startDay}–${endDay}일)`,
          summary: "연방공개시장위원회 회의. 성명은 회의 마지막 날 발표됩니다.",
          agency: "Federal Reserve",
          publishedAt: endDate,
          effectiveDate: endDate,
          commentCloseDate: null,
          url: calendarUrl,
        });
      }
      const minutesRe = /Minutes: PDF \| HTML \(Released (January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})\)/g;
      while ((match = minutesRe.exec(block)) !== null) {
        const month = MONTHS[match[1] ?? ""] ?? 0;
        if (!month) continue;
        const date = `${match[3]}-${String(month).padStart(2, "0")}-${(match[2] ?? "").padStart(2, "0")}`;
        rows.push({
          provider: "fedrss",
          externalId: `fomc-minutes-${date}`,
          kind: "fomc_minutes",
          title: "FOMC 의사록 공개",
          summary: "직전 FOMC 회의 의사록이 공개되는 날입니다.",
          agency: "Federal Reserve",
          publishedAt: date,
          effectiveDate: date,
          commentCloseDate: null,
          url: calendarUrl,
        });
      }
    }
  } catch {
    // Calendar page failure must not sink the RSS collection; the missing
    // FOMC rows simply stay at their last stored state.
  }

  if (rows.length === 0) throw new ProviderError("연준 RSS에서 항목을 읽지 못했습니다.", monetary.status, monetaryUrl);
  const total = await savePolicyEvents(ctx, rows);
  return { endpoint: `${monetaryUrl} + ${allUrl}`, httpStatus: monetary.status, itemCount: total };
}

// --- Market quotes via ctx.tool.finance_ticker ---

export interface InstrumentDef {
  key: string; // stored symbol key
  labelKo: string;
  group: "index" | "sector" | "stock" | "macro";
  candidates: string[]; // tried in order until one resolves with a price
  priceRange: [number, number]; // plausibility guard against wrong-instrument matches
}

export const INSTRUMENTS: InstrumentDef[] = [
  // finance_ticker accepts plain tickers only (no ^, =, - symbols), so
  // indices are tracked through their liquid ETFs and labeled as such.
  { key: "SPY", labelKo: "S&P 500 추종 ETF (SPY)", group: "index", candidates: ["SPY"], priceRange: [200, 1500] },
  { key: "QQQ", labelKo: "나스닥 100 추종 ETF (QQQ)", group: "index", candidates: ["QQQ"], priceRange: [200, 1500] },
  { key: "DIA", labelKo: "다우존스 산업평균 추종 ETF (DIA)", group: "index", candidates: ["DIA"], priceRange: [150, 1200] },
  { key: "IWM", labelKo: "러셀 2000 추종 ETF (IWM)", group: "index", candidates: ["IWM"], priceRange: [80, 500] },
  { key: "XLK", labelKo: "기술 (XLK)", group: "sector", candidates: ["XLK"], priceRange: [30, 600] },
  { key: "XLF", labelKo: "금융 (XLF)", group: "sector", candidates: ["XLF"], priceRange: [15, 250] },
  { key: "XLE", labelKo: "에너지 (XLE)", group: "sector", candidates: ["XLE"], priceRange: [20, 300] },
  { key: "XLV", labelKo: "헬스케어 (XLV)", group: "sector", candidates: ["XLV"], priceRange: [40, 500] },
  { key: "XLY", labelKo: "임의소비재 (XLY)", group: "sector", candidates: ["XLY"], priceRange: [40, 500] },
  { key: "XLP", labelKo: "필수소비재 (XLP)", group: "sector", candidates: ["XLP"], priceRange: [30, 300] },
  { key: "XLI", labelKo: "산업재 (XLI)", group: "sector", candidates: ["XLI"], priceRange: [50, 500] },
  { key: "XLB", labelKo: "소재 (XLB)", group: "sector", candidates: ["XLB"], priceRange: [20, 300] },
  { key: "XLU", labelKo: "유틸리티 (XLU)", group: "sector", candidates: ["XLU"], priceRange: [20, 250] },
  { key: "XLRE", labelKo: "부동산 (XLRE)", group: "sector", candidates: ["XLRE"], priceRange: [15, 200] },
  { key: "XLC", labelKo: "커뮤니케이션 (XLC)", group: "sector", candidates: ["XLC"], priceRange: [30, 400] },
  { key: "AAPL", labelKo: "애플 (AAPL)", group: "stock", candidates: ["AAPL"], priceRange: [50, 1500] },
  { key: "NVDA", labelKo: "엔비디아 (NVDA)", group: "stock", candidates: ["NVDA"], priceRange: [20, 1500] },
  { key: "MSFT", labelKo: "마이크로소프트 (MSFT)", group: "stock", candidates: ["MSFT"], priceRange: [80, 2000] },
  { key: "SHY", labelKo: "단기 국채 ETF (SHY, 1-3년)", group: "macro", candidates: ["SHY"], priceRange: [50, 120] },
  { key: "IEF", labelKo: "중기 국채 ETF (IEF, 7-10년)", group: "macro", candidates: ["IEF"], priceRange: [60, 160] },
  { key: "TLT", labelKo: "장기 국채 ETF (TLT, 20년+)", group: "macro", candidates: ["TLT"], priceRange: [40, 220] },
  { key: "UUP", labelKo: "달러 강세 ETF (UUP)", group: "macro", candidates: ["UUP"], priceRange: [15, 80] },
  { key: "USO", labelKo: "원유 ETF (USO)", group: "macro", candidates: ["USO"], priceRange: [20, 250] },
  { key: "VIXY", labelKo: "변동성 선물 ETF (VIXY)", group: "macro", candidates: ["VIXY"], priceRange: [5, 200] },
];

async function fetchQuote(
  ctx: Ctx,
  key: string,
  labelKo: string,
  group: string,
  candidates: string[],
  priceRange?: [number, number],
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const since = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const errors: string[] = [];
  let lastError = "시세를 찾지 못했습니다.";
  for (const symbol of candidates) {
    try {
      const { content } = await ctx.tool.finance_ticker(symbol, { interval: "1d", since });
      const instrument = content.instrument;
      if (!instrument || instrument.price === null || instrument.price === undefined) {
        errors.push(`${symbol}: 가격 없음`);
        continue;
      }
      if (instrument.currency && instrument.currency !== "USD") {
        errors.push(`${symbol}: 다른 통화(${instrument.currency}) 종목으로 매칭되어 제외`);
        continue;
      }
      if (priceRange && (instrument.price < priceRange[0] || instrument.price > priceRange[1])) {
        errors.push(
          `${symbol}: ${instrument.name ?? "이름 없음"} 가격 ${instrument.price}이(가) 예상 범위 밖이라 다른 종목 매칭으로 판단해 제외`,
        );
        continue;
      }
      const points = (instrument.history?.points ?? [])
        .filter((p) => p.date && p.close !== null && p.close !== undefined)
        .map((p) => ({ date: (p.date ?? "").slice(0, 10), close: p.close as number }));
      // Finnhub owns the displayed price when it has collected one; this
      // channel then only refreshes the daily history and the name, so a
      // history refresh never overwrites a Finnhub quote (and the DIA
      // wrong-instrument match here can never blank a good DIA price).
      const existingRows = await db
        .select()
        .from(schema.quotes)
        .where(eq(schema.quotes.symbol, key))
        .limit(1);
      const existing = existingRows[0];
      const keepFinnhub = existing?.source === "finnhub" && existing.price !== null;
      const row = keepFinnhub
        ? {
            symbol: key,
            labelKo,
            groupName: group,
            name: instrument.name ?? existing.name,
            price: existing.price,
            change: existing.change,
            changePercent: existing.changePercent,
            currency: existing.currency ?? instrument.currency ?? null,
            marketStatus: existing.marketStatus,
            asOf: existing.asOf,
            historyJson: points.length > 0 ? JSON.stringify(points) : existing.historyJson,
            fetchedAt: existing.fetchedAt,
            lastError: null,
            source: existing.source,
            dayOpen: existing.dayOpen,
            dayHigh: existing.dayHigh,
            dayLow: existing.dayLow,
            prevClose: existing.prevClose,
          }
        : {
            symbol: key,
            labelKo,
            groupName: group,
            name: instrument.name,
            price: instrument.price,
            change: instrument.change ?? null,
            changePercent: instrument.change_percent ?? null,
            currency: instrument.currency ?? null,
            marketStatus: instrument.market_status ?? null,
            asOf: instrument.as_of ?? null,
            historyJson: points.length > 0 ? JSON.stringify(points) : null,
            fetchedAt: new Date(),
            lastError: null,
            source: "finance",
            dayOpen: null,
            dayHigh: null,
            dayLow: null,
            prevClose: null,
          };
      await db
        .insert(schema.quotes)
        .values(row)
        .onConflictDoUpdate({ target: schema.quotes.symbol, set: row });
      return true;
    } catch (error) {
      errors.push(`${symbol}: ${String(error).slice(0, 120)}`);
    }
  }
  lastError = errors.join(" / ") || lastError;
  // Record the failure on the row without wiping the last good price.
  // When Finnhub already supplied a price, a history-channel miss (the
  // DIA wrong-instrument match) is not a user-facing error.
  const existingRows = await db
    .select({ price: schema.quotes.price, source: schema.quotes.source })
    .from(schema.quotes)
    .where(eq(schema.quotes.symbol, key))
    .limit(1);
  const hasFinnhubPrice = existingRows[0]?.source === "finnhub" && existingRows[0].price !== null;
  await db
    .insert(schema.quotes)
    .values({ symbol: key, labelKo, groupName: group, lastError: hasFinnhubPrice ? null : lastError })
    .onConflictDoUpdate({
      target: schema.quotes.symbol,
      set: { labelKo, groupName: group, lastError: hasFinnhubPrice ? null : lastError },
    });
  return hasFinnhubPrice;
}

async function collectQuotes(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const watch = await db.select().from(schema.watchlist);
  const jobs: { key: string; labelKo: string; group: string; candidates: string[]; priceRange?: [number, number] }[] = [
    ...INSTRUMENTS.map((i) => ({
      key: i.key,
      labelKo: i.labelKo,
      group: i.group,
      candidates: i.candidates,
      priceRange: i.priceRange,
    })),
    // A watchlist ticker that is also a tracked instrument keeps the
    // instrument definition (label/group); the watchlist still lists it.
    ...watch
      .filter((w) => !INSTRUMENTS.some((i) => i.key === w.ticker))
      .map((w) => ({ key: w.ticker, labelKo: w.ticker, group: "watchlist", candidates: [w.ticker] })),
  ];
  // Drop quote rows for instruments no longer tracked (definition changes).
  const tracked = new Set(jobs.map((j) => j.key));
  const existing = await db.select({ symbol: schema.quotes.symbol, groupName: schema.quotes.groupName }).from(schema.quotes);
  const stale = existing.filter((r) => r.groupName !== "watchlist" && !tracked.has(r.symbol)).map((r) => r.symbol);
  if (stale.length > 0) await db.delete(schema.quotes).where(inArray(schema.quotes.symbol, stale));
  let okCount = 0;
  // Small batches: the finance channel is a managed tool, not a bulk API.
  for (let i = 0; i < jobs.length; i += 5) {
    const batch = jobs.slice(i, i + 5);
    const results = await Promise.all(
      batch.map((job) => fetchQuote(ctx, job.key, job.labelKo, job.group, job.candidates, job.priceRange)),
    );
    okCount += results.filter(Boolean).length;
  }
  if (okCount === 0) {
    throw new ProviderError("모든 시세 조회가 실패했습니다.", null, "ctx.tool.finance_ticker");
  }
  return { endpoint: "ctx.tool.finance_ticker", httpStatus: null, itemCount: okCount };
}

// --- Congress.gov (key in settings) and FRED/BEA (Secure Vault connectors) ---
// Keys live only in the settings table. They are interpolated into the
// request URL at call time and never written to logs or responses; log
// endpoints are recorded without the key.

async function readSetting(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

export async function hasApiKey(ctx: Ctx, provider: ProviderId): Promise<boolean> {
  const setting = PROVIDER_META[provider].keySetting;
  if (!setting) return false;
  const value = await readSetting(ctx, setting);
  return value !== null && value.length > 0;
}

// FRED / BEA / Congress.gov are collected by an agent task running the
// Secure Vault connector helpers (custom.fred / custom.bea /
// custom.congress-gov), which writes back through ingest actions — the
// API keys never enter this Space. runProvider therefore never collects
// them directly; it only serves the mock-failure drill for them.
async function collectViaConnector(provider: ProviderId): Promise<CollectResult> {
  throw new ProviderError(
    `${provider} 수집은 커넥터 에이전트 작업으로 실행됩니다.`,
    null,
    provider === "fred"
      ? "https://api.stlouisfed.org/fred/series/observations"
      : provider === "congress"
        ? "https://api.congress.gov/v3/bill"
        : provider === "finnhub"
          ? "https://finnhub.io/api/v1/quote"
          : "https://apps.bea.gov/api/data/",
  );
}


// --- V1.0 calendar: official release schedules ---
// BEA schedule page, Census list-view, EIA weekly petroleum schedule
// (standard Wednesday 10:30 ET + published holiday exceptions),
// TreasuryDirect announced auctions, and FOMC dates already stored from
// the Board's calendar page. BLS blocks direct fetches from this
// environment (HTTP 403 verified) and earnings dates need IR checks, so
// those arrive through the agent task + ingestCalendarEvents instead.

export interface CalendarEventInput {
  id: string;
  source: string;
  kind: string;
  titleKo: string;
  titleEn?: string | null;
  eventDate: string; // YYYY-MM-DD America/New_York
  eventTimeEt?: string | null; // HH:MM
  referencePeriod?: string | null;
  confirmed?: boolean;
  sourceUrl: string;
  relatedSeries?: string | null;
  consensusValue?: number | null;
  consensusNote?: string | null;
}

// Eastern wall time -> UTC instant, DST-correct via Intl.
export function easternToUtcIso(date: string, timeEt: string | null | undefined): string | null {
  if (!timeEt || !/^\d{2}:\d{2}$/.test(timeEt)) return null;
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const [hh = 0, mm = 0] = timeEt.split(":").map(Number);
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
    guess += Date.UTC(y, m - 1, d, hh, mm) - asUtc;
  }
  return new Date(guess).toISOString();
}

export async function saveCalendarEvents(
  ctx: Ctx,
  events: CalendarEventInput[],
): Promise<{ saved: number; changed: number }> {
  if (events.length === 0) return { saved: 0, changed: 0 };
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const existing = await db
    .select()
    .from(schema.calendarEvents)
    .where(inArray(schema.calendarEvents.id, events.map((e) => e.id)));
  const byId = new Map(existing.map((r) => [r.id, r]));
  let changed = 0;
  const statements: BatchItem<"sqlite">[] = [];
  for (const event of events) {
    const prior = byId.get(event.id);
    // A moved date is a reschedule: keep the old date visible.
    const moved = prior !== undefined && prior.eventDate !== event.eventDate;
    if (moved) changed += 1;
    const row = {
      id: event.id,
      source: event.source,
      kind: event.kind,
      titleKo: event.titleKo,
      titleEn: event.titleEn ?? null,
      eventDate: event.eventDate,
      eventTimeEt: event.eventTimeEt ?? null,
      startsAtUtc: easternToUtcIso(event.eventDate, event.eventTimeEt),
      referencePeriod: event.referencePeriod ?? null,
      confirmed: event.confirmed ?? true,
      sourceUrl: event.sourceUrl,
      relatedSeries: event.relatedSeries ?? null,
      consensusValue: event.consensusValue ?? null,
      consensusNote: event.consensusNote ?? null,
      previousDate: moved ? (prior?.eventDate ?? null) : (prior?.previousDate ?? null),
      changeNote: moved
        ? `일정 변경: ${prior?.eventDate} → ${event.eventDate} (공식 일정 재수집에서 확인)`
        : (prior?.changeNote ?? null),
      firstSeenAt: prior?.firstSeenAt ?? now,
      updatedAt: now,
    };
    statements.push(
      db
        .insert(schema.calendarEvents)
        .values(row)
        .onConflictDoUpdate({ target: schema.calendarEvents.id, set: row }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return { saved: events.length, changed };
}

function htmlToText(html: string): string {
  return decodeXml(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " "));
}

const MONTH_NAME_TO_NUM: Record<string, number> = MONTHS;
function parseUsDate(monthName: string, day: string, year: string): string | null {
  const month = MONTH_NAME_TO_NUM[monthName];
  if (!month) return null;
  return `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
}
function to24h(hour: string, minute: string, ampm: string): string {
  let h = Number(hour) % 12;
  if (/pm/i.test(ampm)) h += 12;
  return `${String(h).padStart(2, "0")}:${minute}`;
}

async function collectBeaSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.bea.gov/news/schedule";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  const year = new Date().getUTCFullYear();
  const events: CalendarEventInput[] = [];
  // "December 23 8:30 AM News GDP (Third Estimate), ... 3rd Quarter 2026"
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}) (\d{1,2}):(\d{2}) (AM|PM) (?:News|Data) ([^]+?)(?= (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2} \d{1,2}:\d{2} (?:AM|PM)| Quick Links| Release Schedule|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const [, monthName = "", day = "", hour = "", minute = "", ampm = "", rawTitle = ""] = match;
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 160);
    if (!title) continue;
    // Schedule page shows the current year; a January date seen in
    // December belongs to next year.
    const monthNum = MONTH_NAME_TO_NUM[monthName] ?? 1;
    const eventYear = monthNum === 1 && new Date().getUTCMonth() === 11 ? year + 1 : year;
    const date = parseUsDate(monthName, day, String(eventYear));
    if (!date) continue;
    const related = /Gross Domestic Product|GDP/i.test(title)
      ? "bea:GDP_GROWTH_Q"
      : /Personal Income/i.test(title)
        ? "bea:PERSONAL_INCOME_M"
        : null;
    events.push({
      id: `bea:${date}:${title.slice(0, 40)}`,
      source: "bea",
      kind: "indicator",
      titleKo: `BEA 발표: ${title}`,
      titleEn: title,
      eventDate: date,
      eventTimeEt: to24h(hour, minute, ampm),
      confirmed: true,
      sourceUrl: url,
      relatedSeries: related,
    });
  }
  return events;
}

const CENSUS_SERIES: [RegExp, string][] = [
  [/Retail and Food Services/i, "fred:RSAFS"],
  [/New Residential Construction|Housing Starts/i, "fred:HOUST"],
];
async function collectCensusSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.census.gov/economic-indicators/calendar-listview.html";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  const events: CalendarEventInput[] = [];
  // "... January 15, 2027 8:30 AM December 2026 A202701150830 A202612 Advance Monthly Sales..."
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2}) (AM|PM) ([A-Za-z]+ \d{4}|[A-Za-z]+ Quarter \d{4}) A\d+ A\d+ ([^]+?)(?= (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} \d{1,2}:\d{2} (?:AM|PM)|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const [, monthName = "", day = "", year = "", hour = "", minute = "", ampm = "", period = "", rawTitle = ""] = match;
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 160);
    const date = parseUsDate(monthName, day, year);
    if (!date || !title) continue;
    const related = CENSUS_SERIES.find(([pattern]) => pattern.test(title))?.[1] ?? null;
    events.push({
      id: `census:${date}:${title.slice(0, 40)}`,
      source: "census",
      kind: "indicator",
      titleKo: `센서스국 발표: ${title}`,
      titleEn: title,
      eventDate: date,
      eventTimeEt: to24h(hour, minute, ampm),
      referencePeriod: period,
      confirmed: true,
      sourceUrl: url,
      relatedSeries: related,
    });
    if (events.length >= 80) break;
  }
  return events;
}

async function collectEiaSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.eia.gov/petroleum/supply/weekly/schedule.php";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  // Holiday exceptions: "Data for the week ending Jan 16, 2026 | alternate
  // release Jan 22, 2026 Thursday 12:00 p.m. | MLK Day"
  const exceptions = new Map<string, { date: string; time: string }>();
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (?:Monday|Tuesday|Wednesday|Thursday|Friday) (\d{1,2}):(\d{2}) (a\.m\.|p\.m\.)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const weekEnding = parseUsDate(match[1] ?? "", match[2] ?? "", match[3] ?? "");
    const altDate = parseUsDate(match[4] ?? "", match[5] ?? "", match[6] ?? "");
    if (!weekEnding || !altDate) continue;
    exceptions.set(weekEnding, {
      date: altDate,
      time: to24h(match[7] ?? "12", match[8] ?? "00", (match[9] ?? "").startsWith("p") ? "PM" : "AM"),
    });
  }
  // Standard release: Wednesday 10:30 ET for the week ending the prior
  // Friday, per the same official page; exceptions override.
  const events: CalendarEventInput[] = [];
  const today = new Date();
  for (let i = 0; i < 70; i += 1) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    if (day.getUTCDay() !== 3) continue; // Wednesday
    const wednesday = day.toISOString().slice(0, 10);
    const friday = new Date(day.getTime() - 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const exception = exceptions.get(friday);
    events.push({
      id: `eia:wpsr:${friday}`,
      source: "eia",
      kind: "indicator",
      titleKo: "EIA 주간 석유 현황 보고 (원유 재고)",
      titleEn: "Weekly Petroleum Status Report",
      eventDate: exception?.date ?? wednesday,
      eventTimeEt: exception?.time ?? "10:30",
      referencePeriod: `week ending ${friday}`,
      confirmed: true,
      sourceUrl: url,
      relatedSeries: "fred:DCOILWTICO",
    });
    if (events.length >= 10) break;
  }
  return events;
}

async function collectTreasuryAuctions(): Promise<CalendarEventInput[]> {
  const url = "https://www.treasurydirect.gov/TA_WS/securities/announced?format=json";
  const { text } = await fetchWithRetry(url);
  const payload: unknown = JSON.parse(text);
  if (!Array.isArray(payload)) return [];
  const events: CalendarEventInput[] = [];
  for (const row of payload) {
    if (!isRecord(row)) continue;
    const closeDate = asString(row.competitiveAuctionCloseDate)?.slice(0, 10);
    const closeTime = asString(row.competitiveAuctionCloseTime);
    const description = asString(row.securityDescription) ?? asString(row.securityTerm);
    const cusip = asString(row.cusip);
    if (!closeDate || !description || !cusip) continue;
    const timeMatch = closeTime?.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    const offering = asNumber(row.offeringAmount);
    events.push({
      id: `treasury:auction:${cusip}`,
      source: "treasury",
      kind: "auction",
      titleKo: `국채 입찰: ${description}${offering ? ` ($${(offering / 1e9).toFixed(0)}B)` : ""}`,
      titleEn: `${description} auction`,
      eventDate: closeDate,
      eventTimeEt: timeMatch ? to24h(timeMatch[1] ?? "1", timeMatch[2] ?? "00", timeMatch[3] ?? "PM") : null,
      referencePeriod: cusip,
      confirmed: true,
      sourceUrl: "https://www.treasurydirect.gov/auctions/announcements-data-results/",
      relatedSeries: null,
    });
  }
  return events.slice(0, 60);
}

async function collectCalendar(ctx: Ctx): Promise<CollectResult> {
  const sources: [string, () => Promise<CalendarEventInput[]>][] = [
    ["BEA", collectBeaSchedule],
    ["Census", collectCensusSchedule],
    ["EIA", collectEiaSchedule],
    ["TreasuryDirect", collectTreasuryAuctions],
  ];
  const settled = await Promise.allSettled(sources.map(([, fn]) => fn()));
  const events: CalendarEventInput[] = [];
  const failures: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") events.push(...result.value);
    else failures.push(`${sources[i]?.[0]}: ${String(result.reason).slice(0, 120)}`);
  });
  // FOMC meeting/minutes dates already stored from the Board calendar.
  const db = ctx.db<typeof schema>();
  const fomcRows = await db
    .select()
    .from(schema.policyEvents)
    .where(inArray(schema.policyEvents.kind, ["fomc", "fomc_minutes"]));
  for (const row of fomcRows) {
    if (!row.effectiveDate) continue;
    events.push({
      id: `fed:${row.externalId}`,
      source: "fed",
      kind: row.kind,
      titleKo: row.title,
      eventDate: row.effectiveDate,
      eventTimeEt: row.kind === "fomc" ? "14:00" : "14:00",
      confirmed: true,
      sourceUrl: row.url,
      relatedSeries: "fred:DFF",
    });
  }
  // Federal Register comment deadlines as calendar entries.
  const deadlineRows = await db
    .select()
    .from(schema.policyEvents)
    .where(eq(schema.policyEvents.kind, "proposed_rule"));
  const today = new Date().toISOString().slice(0, 10);
  for (const row of deadlineRows) {
    if (!row.commentCloseDate || row.commentCloseDate < today) continue;
    events.push({
      id: `fedreg:deadline:${row.externalId}`,
      source: "fedreg",
      kind: "deadline",
      titleKo: `규제 의견 제출 마감: ${row.title.slice(0, 80)}`,
      titleEn: row.title,
      eventDate: row.commentCloseDate,
      eventTimeEt: null,
      confirmed: true,
      sourceUrl: row.url,
    });
  }
  if (events.length === 0) {
    throw new ProviderError(
      `공식 일정 수집 실패: ${failures.join(" / ") || "일정 없음"}`,
      null,
      "calendar (BEA/Census/EIA/TreasuryDirect)",
    );
  }
  const { saved } = await saveCalendarEvents(ctx, events);
  return {
    endpoint: `BEA/Census/EIA/TreasuryDirect/Fed 일정${failures.length ? ` (부분 실패: ${failures.join(" / ")})` : ""}`,
    httpStatus: 200,
    itemCount: saved,
  };
}

// --- Bills: stage derivation from the full action list ---
export type BillStage =
  | "introduced" | "committee" | "passed_house" | "passed_senate"
  | "passed_both" | "presented" | "signed" | "law" | "vetoed" | "other";

export const BILL_STAGE_LABELS: Record<BillStage, string> = {
  introduced: "발의",
  committee: "위원회 심의",
  passed_house: "하원 통과",
  passed_senate: "상원 통과",
  passed_both: "양원 통과",
  presented: "대통령 송부",
  signed: "대통령 서명",
  law: "법률 발효",
  vetoed: "거부권 행사",
  other: "진행 중",
};

export function deriveBillStage(
  actions: { text?: string | null }[],
  laws: unknown[],
  originChamber: string | null,
): BillStage {
  const texts = actions.map((a) => a.text ?? "");
  const has = (re: RegExp) => texts.some((t) => re.test(t));
  if (laws.length > 0 || has(/became public law|became private law/i)) return "law";
  if (has(/vetoed by president/i)) return "vetoed";
  if (has(/signed by president/i)) return "signed";
  if (has(/presented to president/i)) return "presented";
  const passedHouse = has(/passed house|agreed to in house/i);
  const passedSenate = has(/passed senate|agreed to in senate/i);
  if (passedHouse && passedSenate) return "passed_both";
  if (passedHouse) return "passed_house";
  if (passedSenate) return "passed_senate";
  if (has(/reported by|placed on .* calendar|committee.*discharged|hearings? held|markup/i)) return "committee";
  if (has(/referred to|introduced in/i)) return "committee";
  void originChamber;
  return texts.length > 0 ? "introduced" : "other";
}

export function billUrl(congress: number, type: string, number: string): string {
  const slug =
    type === "HR" ? "house-bill"
    : type === "S" ? "senate-bill"
    : type === "HRES" ? "house-resolution"
    : type === "SRES" ? "senate-resolution"
    : type === "HJRES" ? "house-joint-resolution"
    : type === "SJRES" ? "senate-joint-resolution"
    : type === "HCONRES" ? "house-concurrent-resolution"
    : type === "SCONRES" ? "senate-concurrent-resolution"
    : "house-bill";
  return `https://www.congress.gov/bill/${congress}th-congress/${slug}/${number}`;
}

// Series whose values are materially revised after first release; these
// get ALFRED vintage history. Daily market yields/spreads are not
// revised in a way that changes interpretation, so they are excluded.
export const VINTAGE_SERIES = [
  "GDPC1", "INDPRO", "RSAFS", "HOUST", "M2SL", "UMCSENT", "ICSA", "WALCL", "NFCI", "STLFSI4",
  "PAYEMS", "UNRATE", "CPIAUCSL", "PCEPI", "PCEPILFE", "PERMIT", "TCU", "PSAVERT",
];

// FRED release calendar: release id -> Korean label, standard Eastern
// release time, related stored series. Release dates come from the
// fred/release/dates API (agencies' schedules as published via FRED);
// BLS future dates are often absent there, so BLS also arrives via the
// agent task from bls.gov directly.
export const RELEASE_CALENDAR: {
  releaseId: string; titleKo: string; timeEt: string; relatedSeries: string | null; source: string;
}[] = [
  { releaseId: "10", titleKo: "소비자물가지수 (CPI)", timeEt: "08:30", relatedSeries: "bls:CUSR0000SA0", source: "bls" },
  { releaseId: "50", titleKo: "고용상황 (비농업 고용·실업률)", timeEt: "08:30", relatedSeries: "bls:LNS14000000", source: "bls" },
  { releaseId: "46", titleKo: "생산자물가지수 (PPI)", timeEt: "08:30", relatedSeries: "bls:WPSFD49207", source: "bls" },
  { releaseId: "53", titleKo: "국내총생산 (GDP)", timeEt: "08:30", relatedSeries: "bea:GDP_GROWTH_Q", source: "bea" },
  { releaseId: "54", titleKo: "개인소득·소비 (PCE 포함)", timeEt: "08:30", relatedSeries: "bea:PCE_PRICE_M", source: "bea" },
  { releaseId: "13", titleKo: "산업생산 (G.17)", timeEt: "09:15", relatedSeries: "fred:INDPRO", source: "fed" },
  { releaseId: "9", titleKo: "소매판매 (속보)", timeEt: "08:30", relatedSeries: "fred:RSAFS", source: "census" },
  { releaseId: "27", titleKo: "신규 주택건설 (착공·허가)", timeEt: "08:30", relatedSeries: "fred:HOUST", source: "census" },
  { releaseId: "180", titleKo: "주간 신규 실업수당 청구", timeEt: "08:30", relatedSeries: "fred:ICSA", source: "bls" },
  { releaseId: "21", titleKo: "통화량 (H.6, M2)", timeEt: "13:00", relatedSeries: "fred:M2SL", source: "fed" },
];



// --- Nasdaq official API: full daily OHLCV history ---
// Verified live: the free endpoint caps history at the most recent
// 10 years (DIA 2,514 rows from 2016-12-12 despite fromdate=1990;
// Stooq bot-blocks this environment and Finnhub candles are premium).
// That meets the 10-year minimum; full since-inception ETF history is
// not available from a free source and is labeled as a limitation. The vendor close is stored as published;
// dividend adjustment and total return are not provided by this source
// and are labeled as unavailable rather than synthesized. Stooq was
// tested and bot-blocks this environment; Finnhub candles are premium;
// the Muse finance channel returns closes only for a limited window.
export async function collectNasdaqHistory(
  ctx: Ctx,
  symbols: { key: string; group: string }[],
  fromDate: string,
  onSymbol?: (symbol: string, saved: number, totalRecords: number | null) => Promise<void>,
): Promise<{ total: number; failures: string[]; perSymbol: Record<string, { saved: number; totalRecords: number | null; first: string | null; last: string | null }> }> {
  const db = ctx.db<typeof schema>();
  const failures: string[] = [];
  const perSymbol: Record<string, { saved: number; totalRecords: number | null; first: string | null; last: string | null }> = {};
  let total = 0;
  for (const { key, group } of symbols) {
    const assetClass = group === "stock" || group === "watchlist" ? "stocks" : "etf";
    const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(key)}/historical?assetclass=${assetClass}&fromdate=${fromDate}&limit=99999`;
    try {
      const { text } = await fetchWithRetry(url, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
        timeoutMs: 60000,
        retries: 2,
      });
      const payload: unknown = JSON.parse(text);
      const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
      const table = data && isRecord(data.tradesTable) ? data.tradesTable : null;
      const rows = table && Array.isArray(table.rows) ? table.rows : [];
      const totalRecords = data ? asNumber(data.totalRecords) : null;
      const parsed: { date: string; open: number | null; high: number | null; low: number | null; close: number; volume: number | null }[] = [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const rawDate = asString(row.date);
        const close = asNumber(String(row.close ?? "").replace(/[$,]/g, ""));
        if (!rawDate || close === null) continue;
        const m = rawDate.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (!m) continue;
        const num = (v: unknown) => asNumber(String(v ?? "").replace(/[$,]/g, ""));
        parsed.push({
          date: `${m[3]}-${m[1]}-${m[2]}`,
          open: num(row.open),
          high: num(row.high),
          low: num(row.low),
          close,
          volume: num(row.volume),
        });
      }
      if (parsed.length === 0) {
        failures.push(`${key}: Nasdaq가 일봉을 반환하지 않았습니다.`);
        continue;
      }
      parsed.sort((a, b) => a.date.localeCompare(b.date));
      const now = new Date();
      const statements: BatchItem<"sqlite">[] = [];
      for (let i = 0; i < parsed.length; i += 200) {
        statements.push(
          db
            .insert(schema.priceHistory)
            .values(parsed.slice(i, i + 200).map((r) => ({ symbol: key, ...r, source: "nasdaq", fetchedAt: now })))
            .onConflictDoUpdate({
              target: [schema.priceHistory.symbol, schema.priceHistory.date],
              set: {
                open: sql`excluded.open`,
                high: sql`excluded.high`,
                low: sql`excluded.low`,
                close: sql`excluded.close`,
                volume: sql`excluded.volume`,
                source: sql`excluded.source`,
                fetchedAt: now,
              },
            }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Keep the quotes historyJson (chart/returns) in sync with the full
      // close history so existing panels gain the long range too.
      const historyJson = JSON.stringify(parsed.map((r) => ({ date: r.date, close: r.close })));
      await db
        .insert(schema.quotes)
        .values({ symbol: key, labelKo: key, groupName: group, historyJson })
        .onConflictDoUpdate({ target: schema.quotes.symbol, set: { historyJson } });
      total += parsed.length;
      perSymbol[key] = {
        saved: parsed.length,
        totalRecords,
        first: parsed[0]?.date ?? null,
        last: parsed[parsed.length - 1]?.date ?? null,
      };
      if (onSymbol) await onSymbol(key, parsed.length, totalRecords);
    } catch (error) {
      failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return { total, failures, perSymbol };
}

async function collectNasdaq(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const watch = await db.select().from(schema.watchlist);
  const symbols = [
    ...INSTRUMENTS.map((i) => ({ key: i.key, group: i.group as string })),
    ...watch
      .filter((w) => !INSTRUMENTS.some((i) => i.key === w.ticker))
      .map((w) => ({ key: w.ticker, group: "watchlist" })),
  ];
  // Routine refresh: last 2 years upserted over the backfilled history.
  const from = new Date(Date.now() - 2 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { total, failures } = await collectNasdaqHistory(ctx, symbols, from);
  if (total === 0) {
    throw new ProviderError(`Nasdaq 일봉 수집 실패: ${failures.join(", ")}`.slice(0, 240), null, "https://api.nasdaq.com/");
  }
  return { endpoint: "https://api.nasdaq.com/api/quote/{symbol}/historical", httpStatus: 200, itemCount: total };
}

const COLLECTORS: Record<ProviderId, (ctx: Ctx) => Promise<CollectResult>> = {
  bls: collectBls,
  fred: () => collectViaConnector("fred"),
  treasury: collectTreasury,
  fedreg: collectFedReg,
  fedrss: collectFedRss,
  quotes: collectQuotes,
  congress: () => collectViaConnector("congress"),
  bea: () => collectViaConnector("bea"),
  calendar: collectCalendar,
  finnhub: () => collectViaConnector("finnhub"),
  nasdaq: collectNasdaq,
};

// --- Runner: logging, status, in-flight guard, cache window ---

const inFlight = new Map<string, Promise<ProviderRunResult>>();
const CACHE_WINDOW_MS = 60_000;

export interface ProviderRunResult {
  provider: ProviderId;
  ok: boolean;
  skipped: boolean;
  httpStatus: number | null;
  itemCount: number | null;
  error: string | null;
  // Set when collection was handed to a background connector task instead
  // of completing inline (FRED/BEA).
  message: string | null;
}

export async function markProviderAttempt(ctx: Ctx, provider: ProviderId): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.providerStatus)
    .values({ provider, lastAttemptAt: now, lastSuccessAt: null, lastHttpStatus: null, lastError: null, itemCount: null })
    .onConflictDoUpdate({
      target: schema.providerStatus.provider,
      set: { lastAttemptAt: now, lastError: null },
    });
}

// Single logging/status path for inline collectors and connector ingests:
// attempt vs success times stay separate, failures keep stored data.
export async function recordProviderOutcome(
  ctx: Ctx,
  provider: ProviderId,
  outcome: {
    endpoint: string;
    httpStatus: number | null;
    itemCount: number | null;
    error: string | null;
    startedAt: Date;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const ok = outcome.error === null;
  await db.insert(schema.providerLogs).values({
    provider,
    endpoint: redactSecrets(outcome.endpoint),
    httpStatus: outcome.httpStatus,
    ok,
    itemCount: outcome.itemCount,
    durationMs: Math.max(0, Date.now() - outcome.startedAt.getTime()),
    error: outcome.error ? redactSecrets(outcome.error).slice(0, 300) : null,
    calledAt: outcome.startedAt,
  });
  if (ok) {
    await db
      .insert(schema.providerStatus)
      .values({
        provider,
        lastAttemptAt: outcome.startedAt,
        lastSuccessAt: new Date(),
        lastHttpStatus: outcome.httpStatus,
        lastError: null,
        itemCount: outcome.itemCount,
      })
      .onConflictDoUpdate({
        target: schema.providerStatus.provider,
        set: {
          lastAttemptAt: outcome.startedAt,
          lastSuccessAt: new Date(),
          lastHttpStatus: outcome.httpStatus,
          lastError: null,
          itemCount: outcome.itemCount,
        },
      });
  } else {
    await db
      .insert(schema.providerStatus)
      .values({
        provider,
        lastAttemptAt: outcome.startedAt,
        lastSuccessAt: null,
        lastHttpStatus: outcome.httpStatus,
        lastError: redactSecrets(outcome.error ?? "").slice(0, 300),
        itemCount: null,
      })
      .onConflictDoUpdate({
        target: schema.providerStatus.provider,
        set: {
          lastAttemptAt: outcome.startedAt,
          lastHttpStatus: outcome.httpStatus,
          lastError: redactSecrets(outcome.error ?? "").slice(0, 300),
        },
      });
  }
}

export async function runProvider(
  ctx: Ctx,
  provider: ProviderId,
  options: { force?: boolean; mockFailure?: boolean } = {},
): Promise<ProviderRunResult> {
  const existing = inFlight.get(provider);
  if (existing) return existing;
  const run = (async (): Promise<ProviderRunResult> => {
    const db = ctx.db<typeof schema>();
    if (!options.force && !options.mockFailure) {
      const rows = await db
        .select()
        .from(schema.providerStatus)
        .where(eq(schema.providerStatus.provider, provider))
        .limit(1);
      const lastSuccess = rows[0]?.lastSuccessAt?.getTime() ?? 0;
      if (Date.now() - lastSuccess < CACHE_WINDOW_MS) {
        return {
          provider,
          ok: true,
          skipped: true,
          httpStatus: rows[0]?.lastHttpStatus ?? null,
          itemCount: rows[0]?.itemCount ?? null,
          error: null,
          message: null,
        };
      }
    }
    const startedAt = new Date();
    try {
      const result = options.mockFailure
        ? await (async (): Promise<CollectResult> => {
            // Deliberate mock HTTP 500 for the failure-recovery drill: the
            // same logging/status path runs, stored data is untouched.
            await new Promise((r) => setTimeout(r, 300));
            throw new ProviderError(
              "모의 장애 시험: HTTP 500 (의도적으로 발생시킨 실패)",
              500,
              `mock://${provider}/failure-drill`,
            );
          })()
        : await COLLECTORS[provider](ctx);
      await recordProviderOutcome(ctx, provider, {
        endpoint: result.endpoint,
        httpStatus: result.httpStatus,
        itemCount: result.itemCount,
        error: null,
        startedAt,
      });
      return {
        provider,
        ok: true,
        skipped: false,
        httpStatus: result.httpStatus,
        itemCount: result.itemCount,
        error: null,
        message: null,
      };
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error).slice(0, 240), null, provider);
      // Attempt time moves; last success and stored data do not.
      await recordProviderOutcome(ctx, provider, {
        endpoint: providerError.endpoint,
        httpStatus: providerError.httpStatus,
        itemCount: null,
        error: providerError.message,
        startedAt,
      });
      return {
        provider,
        ok: false,
        skipped: false,
        httpStatus: providerError.httpStatus,
        itemCount: null,
        error: providerError.message,
        message: null,
      };
    } finally {
      // Prune logs to the most recent 5000 rows (call-volume monitoring).
      const stale = await db
        .select({ id: schema.providerLogs.id })
        .from(schema.providerLogs)
        .orderBy(desc(schema.providerLogs.id))
        .offset(5000)
        .catch(() => []);
      if (stale.length > 0) {
        await db
          .delete(schema.providerLogs)
          .where(inArray(schema.providerLogs.id, stale.map((r) => r.id)))
          .catch(() => undefined);
      }
    }
  })();
  inFlight.set(provider, run);
  try {
    return await run;
  } finally {
    inFlight.delete(provider);
  }
}
