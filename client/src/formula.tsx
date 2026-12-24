// MathML formula rendering (native browser typesetting, no external
// font or script). Formulas are static trusted strings defined here —
// never user input — so innerHTML is safe. Each formula carries a
// Korean caption so the symbols are readable without finance training,
// and the block scrolls horizontally on narrow screens instead of
// hiding the formula (the old plain-text 산식 column was desktop-only).

export function Formula({ mathml, captionKo }: { mathml: string; captionKo: string }) {
  return (
    <figure className="my-2 overflow-x-auto border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2">
      <div
        className="text-[15px] leading-relaxed [&_math]:mx-auto"
        // Static formula markup from this file only.
        dangerouslySetInnerHTML={{ __html: `<math display="block">${mathml}</math>` }}
      />
      <figcaption className="mt-1 text-center text-[12px] leading-relaxed text-[var(--dim)]">
        {captionKo}
      </figcaption>
    </figure>
  );
}

const mi = (s: string) => `<mi>${s}</mi>`;
const mn = (s: string) => `<mn>${s}</mn>`;
const mo = (s: string) => `<mo>${s}</mo>`;
const frac = (a: string, b: string) => `<mfrac><mrow>${a}</mrow><mrow>${b}</mrow></mfrac>`;
const sub = (a: string, b: string) => `<msub><mrow>${a}</mrow><mrow>${b}</mrow></msub>`;
const sup = (a: string, b: string) => `<msup><mrow>${a}</mrow><mrow>${b}</mrow></msup>`;
const sqrt = (a: string) => `<msqrt><mrow>${a}</mrow></msqrt>`;
const paren = (a: string) => `<mo>(</mo><mrow>${a}</mrow><mo>)</mo>`;

export const FORMULAS = {
  blackScholesD: {
    mathml:
      sub(mi("d"), mn("1")) + mo("=") +
      frac(
        mi("ln") + paren(frac(mi("S"), mi("K"))) + mo("+") +
          paren(mi("r") + mo("−") + mi("q") + mo("+") + frac(sup(mi("σ"), mn("2")), mn("2"))) + mi("T"),
        mi("σ") + sqrt(mi("T")),
      ) +
      mo(",") + sub(mi("d"), mn("2")) + mo("=") + sub(mi("d"), mn("1")) + mo("−") + mi("σ") + sqrt(mi("T")),
    captionKo: "S 현재 주가 · K 행사가 · r 무위험금리 · q 배당수익률 · σ 변동성 · T 만기까지 기간(년). d1·d2는 만기에 행사가를 넘을 확률을 표준화한 값입니다.",
  },
  blackScholesPrice: {
    mathml:
      mi("C") + mo("=") + mi("S") + sup(mi("e"), mo("−") + mi("q") + mi("T")) + mi("N") + paren(sub(mi("d"), mn("1"))) +
      mo("−") + mi("K") + sup(mi("e"), mo("−") + mi("r") + mi("T")) + mi("N") + paren(sub(mi("d"), mn("2"))) +
      mo(",") +
      mi("P") + mo("=") + mi("K") + sup(mi("e"), mo("−") + mi("r") + mi("T")) + mi("N") + paren(mo("−") + sub(mi("d"), mn("2"))) +
      mo("−") + mi("S") + sup(mi("e"), mo("−") + mi("q") + mi("T")) + mi("N") + paren(mo("−") + sub(mi("d"), mn("1"))),
    captionKo: "C 콜 가격 · P 풋 가격 · N(·) 표준정규 누적분포. 현재 주가의 기대 수령분에서 행사가의 현재가치를 뺀 구조입니다.",
  },
  greeks: {
    mathml:
      mi("Δ") + sub(mi(""), mi("call")) + mo("=") + sup(mi("e"), mo("−") + mi("q") + mi("T")) + mi("N") + paren(sub(mi("d"), mn("1"))) +
      mo(",") + mi("Γ") + mo("=") +
      frac(sup(mi("e"), mo("−") + mi("q") + mi("T")) + mi("φ") + paren(sub(mi("d"), mn("1"))),
        mi("S") + mi("σ") + sqrt(mi("T"))) +
      mo(",") + mi("ν") + mo("=") + mi("S") + sup(mi("e"), mo("−") + mi("q") + mi("T")) +
      mi("φ") + paren(sub(mi("d"), mn("1"))) + sqrt(mi("T")),
    captionKo: "델타 Δ 주가 1달러당 가격 변화 · 감마 Γ 델타의 변화율 · 베가 ν 변동성 변화에 대한 민감도 · φ 표준정규 확률밀도.",
  },
  dcf: {
    mathml:
      mi("V") + mo("=") +
      `<munderover><mo>∑</mo><mrow>${mi("t")}${mo("=")}${mn("1")}</mrow><mi>n</mi></munderover>` +
      frac(sub(mi("FCFF"), mi("t")), sup(paren(mn("1") + mo("+") + mi("r")), mi("t"))) +
      mo("+") +
      frac(
        frac(sub(mi("FCFF"), mi("n")) + paren(mn("1") + mo("+") + mi("g")), mi("r") + mo("−") + mi("g")),
        sup(paren(mn("1") + mo("+") + mi("r")), mi("n")),
      ),
    captionKo: "V 기업가치 · FCFF 기업 잉여현금흐름(FCF+세후 이자비용) · r 할인율(WACC) · g 영구성장률 · n 예측 기간. 주당 가치는 (V − 순차입금 − 비지배지분) ÷ 희석주식수입니다.",
  },
  betaSharpe: {
    mathml:
      mi("β") + mo("=") +
      frac(mi("Cov") + paren(sub(mi("R"), mi("p")) + mo(",") + sub(mi("R"), mi("m"))),
        mi("Var") + paren(sub(mi("R"), mi("m")))) +
      mo(",") + mi("Sharpe") + mo("=") +
      frac(sub(mi("R"), mi("p")) + mo("−") + sub(mi("R"), mi("f")), sub(mi("σ"), mi("p"))),
    captionKo: "β 시장(SPY) 수익률에 대한 민감도 · R_p 포트폴리오 수익률 · R_m 시장 수익률 · R_f 무위험수익률(3개월 국채) · σ_p 변동성.",
  },
  dupontRoic: {
    mathml:
      mi("ROE") + mo("=") +
      frac(mi("순이익"), mi("매출")) + mo("×") +
      frac(mi("매출"), mi("평균 총자산")) + mo("×") +
      frac(mi("평균 총자산"), mi("평균 자본")) +
      mo(",") + mi("ROIC") + mo("=") +
      frac(mi("NOPAT"), mi("평균 투하자본")),
    captionKo: "DuPont 분해: 순이익률 × (매출÷평균 총자산) × (평균 총자산÷평균 자본). ROIC는 세후 영업이익(NOPAT)을 평균 투하자본으로 나눈 값입니다. 평균은 최신 잔액과 약 1년 전 잔액의 평균입니다.",
  },
  bondPrice: {
    mathml:
      mi("P") + mo("=") +
      `<munderover><mo>∑</mo><mrow>${mi("t")}${mo("=")}${mn("1")}</mrow><mi>n</mi></munderover>` +
      frac(mi("C"), sup(paren(mn("1") + mo("+") + frac(mi("y"), mi("m"))), mi("t"))) +
      mo("+") +
      frac(mi("F"), sup(paren(mn("1") + mo("+") + frac(mi("y"), mi("m"))), mi("n"))),
    captionKo: "P 더티 가격(결제 금액) · C 기간 쿠폰 · F 액면가 · y 만기수익률(YTM) · m 연 지급 횟수 · n 총 지급 횟수. 클린 가격 = 더티 가격 − 경과이자입니다.",
  },
  durationConvexity: {
    mathml:
      sub(mi("D"), mi("Mac")) + mo("=") +
      frac(
        `<munderover><mo>∑</mo><mrow>${mi("t")}${mo("=")}${mn("1")}</mrow><mi>n</mi></munderover>` +
          frac(mi("t"), mi("m")) + mo("·") +
          frac(sub(mi("CF"), mi("t")), sup(paren(mn("1") + mo("+") + frac(mi("y"), mi("m"))), mi("t"))),
        mi("P"),
      ) +
      mo(",") + sub(mi("D"), mi("mod")) + mo("=") +
      frac(sub(mi("D"), mi("Mac")), mn("1") + mo("+") + frac(mi("y"), mi("m"))) +
      mo(",") + frac(mi("Δ") + mi("P"), mi("P")) + mo("≈") +
      mo("−") + sub(mi("D"), mi("mod")) + mi("Δ") + mi("y") +
      mo("+") + frac(mn("1"), mn("2")) + mi("Convexity") + sup(paren(mi("Δ") + mi("y")), mn("2")),
    captionKo: "맥컬레이 듀레이션은 현금흐름 가중평균 회수 기간, 수정 듀레이션은 금리 1%p 변화당 가격 변화율 근사, 볼록성은 그 근사의 곡률 보정입니다.",
  },
  meanVariance: {
    mathml:
      mi("min") + mo(" ") + sup(mi("w"), mi("⊤")) + mi("Σ") + mi("w") +
      mo(",") + mo(" ") + mi("max") + mo(" ") +
      frac(sup(mi("w"), mi("⊤")) + paren(mi("μ") + mo("−") + sub(mi("r"), mi("f"))) + mi("1"),
        sqrt(sup(mi("w"), mi("⊤")) + mi("Σ") + mi("w"))) +
      mo(",") + mo(" ") + sub(mi("w"), mi("i")) + sub(paren(mi("Σ") + mi("w")), mi("i")) +
      mo("=") + frac(sub(sup(mi("σ"), mn("2")), mi("p")), mi("n")),
    captionKo: "w 비중 벡터 · Σ 수익률 공분산 행렬 · μ 기대수익률 · r_f 무위험수익률. 왼쪽이 최소분산, 가운데가 최대 샤프(접점), 오른쪽이 리스크 패리티(종목별 위험 기여 균등) 조건입니다. 제약은 비중 합 1과 종목별 상·하한입니다.",
  },
  shrinkage: {
    mathml:
      mi("Σ̂") + mo("=") + paren(mn("1") + mo("−") + mi("δ")) + mi("S") +
      mo("+") + mi("δ") + mi("m") + mi("I") + mo(",") + mo(" ") +
      mi("m") + mo("=") + frac(mi("tr") + paren(mi("S")), mi("n")),
    captionKo: "S 표본 공분산 · δ Ledoit-Wolf 수축 강도(0~1) · m 평균 분산 · I 단위행렬. 표본 공분산의 추정 오차를 줄이기 위해 대각 행렬 쪽으로 끌어당긴 추정입니다.",
  },
} as const;
