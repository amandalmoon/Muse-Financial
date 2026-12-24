// Market instrument catalog (P2-1 data module). ETF proxies for
// indices stay labeled as proxies in labelKo; priceRange is the
// plausibility guard against wrong-instrument matches.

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
