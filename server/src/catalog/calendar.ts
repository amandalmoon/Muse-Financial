// Release/vintage calendar catalog (P2-1 data module).
// Adding a release or vintage series is a data edit here only;
// collectors in providers.ts read this catalog, never inline copies.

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
