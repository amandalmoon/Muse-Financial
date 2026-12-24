// Derivatives & bond calculators over user inputs only.
//
// No option chain or live bond quotes exist in stored data (free
// sources do not provide them), so these are input-driven calculators:
// Black-Scholes price/Greeks, implied-volatility inversion from a
// user-entered market price, expiry payoff diagrams for standard
// strategies, and bond price/YTM/duration/convexity with the stored
// FRED Treasury curve as the reference yield. Limits are stated with
// the numbers; nothing is presented as a market quote.
import { useId, useMemo, useState } from "react";
import { Chip, SectionTitle, scaleOf } from "./components";
import { XyPlot, xyPath } from "./xy-chart";
import { fmtNumber, fmtSigned } from "./lib";
import { FORMULAS, Formula } from "./formula";
import {
bondMath, bondYtm, bsGreeks, bsPrice, impliedVolPct, type BsInput,
} from "@space/server/finance-math";

const inputCls = "w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm";
const labelCls = "mb-1 block text-[12px] font-bold text-[var(--dim)]";

function NumField({ label, value, onChange }: {
  label: string; value: string; onChange: (v: string) => void;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <input type="number" inputMode="decimal" value={value} aria-label={label}
        className={inputCls} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
const toNum = (s: string): number | null => {
  const n = Number(s);
  return s.trim() === "" || !Number.isFinite(n) ? null : n;
};

// ------------------------------------------------------------ strategies

interface Leg {
  kind: "stock" | "call" | "put";
  side: 1 | -1;
  strike: number;
  premium: number; // per share paid (long) / received (short), BS-priced
  qty: number;
}
const STRATEGIES: { id: string; label: string; desc: string }[] = [
  { id: "longCall", label: "롱 콜", desc: "상승 베팅 · 손실은 프리미엄으로 제한" },
  { id: "longPut", label: "롱 풋", desc: "하락 베팅 · 손실은 프리미엄으로 제한" },
  { id: "coveredCall", label: "커버드 콜", desc: "주식 보유 + 콜 매도 · 상승 이익 상한" },
  { id: "protectivePut", label: "프로텍티브 풋", desc: "주식 보유 + 풋 매수 · 하락 방어" },
  { id: "bullCallSpread", label: "불 콜 스프레드", desc: "낮은 행사가 콜 매수 + 높은 행사가 콜 매도" },
  { id: "bearPutSpread", label: "베어 풋 스프레드", desc: "높은 행사가 풋 매수 + 낮은 행사가 풋 매도" },
  { id: "straddle", label: "스트래들", desc: "같은 행사가 콜+풋 매수 · 큰 움직임 베팅" },
  { id: "strangle", label: "스트랭글", desc: "외가격 콜+풋 매수 · 더 큰 움직임 필요" },
  { id: "ironCondor", label: "아이언 콘도르", desc: "풋·콜 스프레드 매도 · 횡보 베팅" },
];

function strategyLegs(id: string, base: BsInput, widthPct: number): Leg[] {
  const { S, K } = base;
  const w = K * widthPct / 100;
  const prem = (type: "call" | "put", strike: number) =>
    bsPrice(type, { ...base, K: strike });
  const leg = (kind: Leg["kind"], side: 1 | -1, strike: number): Leg => ({
    kind, side, strike, qty: 1,
    premium: kind === "stock" ? S : prem(kind, strike),
  });
  switch (id) {
    case "longCall": return [leg("call", 1, K)];
    case "longPut": return [leg("put", 1, K)];
    case "coveredCall": return [leg("stock", 1, S), leg("call", -1, K + w)];
    case "protectivePut": return [leg("stock", 1, S), leg("put", 1, K - w)];
    case "bullCallSpread": return [leg("call", 1, K), leg("call", -1, K + w)];
    case "bearPutSpread": return [leg("put", 1, K), leg("put", -1, K - w)];
    case "straddle": return [leg("call", 1, K), leg("put", 1, K)];
    case "strangle": return [leg("call", 1, K + w), leg("put", 1, K - w)];
    case "ironCondor": return [
      leg("put", 1, K - 2 * w), leg("put", -1, K - w),
      leg("call", -1, K + w), leg("call", 1, K + 2 * w),
    ];
    default: return [leg("call", 1, K)];
  }
}
function payoffAt(legs: Leg[], spot: number): number {
  return legs.reduce((sum, l) => {
    const intrinsic = l.kind === "stock" ? spot
      : l.kind === "call" ? Math.max(0, spot - l.strike)
      : Math.max(0, l.strike - spot);
    return sum + l.side * l.qty * (intrinsic - l.premium);
  }, 0);
}

function PayoffChart({ legs, spot }: { legs: Leg[]; spot: number }) {
  const [hoverX, setHoverX] = useState<number | null>(null);
  const clipBase = useId().replace(/[^a-zA-Z0-9]/g, "");
  const { points, breakevens, maxProfit, maxLoss, rightSlope, xDomain } = useMemo(() => {
    // Domain covers the spot move range and every strike, so a
    // far-from-spot strike is never silently off-chart; bounds are
    // then rounded outward to the shared nice ticks and the curve is
    // drawn across the full axis domain (no truncated tails).
    const strikes = legs.filter((l) => l.kind !== "stock").map((l) => l.strike);
    const rawLo = Math.min(spot * 0.5, ...(strikes.length ? [Math.min(...strikes) * 0.85] : []));
    const rawHi = Math.max(spot * 1.6, ...(strikes.length ? [Math.max(...strikes) * 1.15] : []));
    const domain = scaleOf([rawLo, rawHi], 6).domain;
    const [lo, hi] = domain;
    const pts: { x: number; y: number }[] = [];
    for (let i = 0; i <= 200; i++) {
      const x = lo + (hi - lo) * i / 200;
      pts.push({ x, y: payoffAt(legs, x) });
    }
    // Include kink points exactly so max profit/loss and breakevens
    // are not understated by grid sampling.
    for (const l of legs) {
      if (l.strike > lo && l.strike < hi) {
        pts.push({ x: l.strike, y: payoffAt(legs, l.strike) });
      }
    }
    pts.sort((a, b) => a.x - b.x);
    const bes: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]; const b = pts[i];
      if (a && b && ((a.y <= 0 && b.y > 0) || (a.y >= 0 && b.y < 0)) && a.y !== b.y) {
        bes.push(a.x + (b.x - a.x) * (0 - a.y) / (b.y - a.y));
      }
    }
    // Unbounded side: slope beyond the right edge. The left side is
    // bounded because the underlying cannot go below zero.
    const slope = payoffAt(legs, hi * 2) - payoffAt(legs, hi);
    const leftValue = payoffAt(legs, 0);
    return {
      points: pts, breakevens: bes, rightSlope: slope, xDomain: domain,
      maxProfit: slope > 0.01 ? null : Math.max(...pts.map((pt) => pt.y), leftValue),
      maxLoss: slope < -0.01 ? null : Math.min(...pts.map((pt) => pt.y), leftValue),
    };
  }, [legs, spot]);
  const [xLo, xHi] = xDomain;
  const readoutX = Math.min(Math.max(hoverX ?? spot, xLo), xHi);
  const readoutY = payoffAt(legs, readoutX);
  const readoutPct = spot > 0 ? (readoutX / spot - 1) * 100 : null;
  const strikes = [...new Set(legs.filter((l) => l.kind !== "stock").map((l) => l.strike))]
    .sort((a, b) => a - b);
  const fmtSignedDollar = (v: number, decimals: number) =>
    `${v > 0 ? "+" : v < 0 ? "-" : ""}$${fmtNumber(Math.abs(v), decimals)}`;
  const fmtDollar = (v: number, step: number) => {
    const decimals = step < 0.1 ? 2 : step < 1 ? 1 : 0;
    return v < 0 ? `-$${fmtNumber(-v, decimals)}` : `$${fmtNumber(v, decimals)}`;
  };
  return (
    <figure className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <figcaption className="px-1">
        <span className="text-sm font-bold">
          만기 페이오프{" "}
          <span className="font-normal text-[var(--dim)]">(주당 손익 · 프리미엄 차감 후)</span>
        </span>
        <p className="tnum mt-1.5 font-mono text-[12px] leading-relaxed" aria-live="polite">
          만기 주가 ${fmtNumber(readoutX, 2)}
          {readoutPct !== null && (
            <span className="text-[var(--dim)]"> (현재가 대비 {fmtSigned(readoutPct, 1, "%")})</span>
          )}
          {" · "}주당 손익{" "}
          <strong style={{ color: readoutY >= 0 ? "var(--up)" : "var(--down)" }}>
            {fmtSignedDollar(readoutY, 2)}
          </strong>
          <span className="text-[var(--dim)]">
            {" "}· 계약당(100주) {fmtSignedDollar(readoutY * 100, 0)}
            {hoverX === null && " — 차트에 닿거나 방향키로 만기 주가를 이동해 읽을 수 있습니다"}
          </span>
        </p>
      </figcaption>
      <XyPlot
        height={300}
        xValues={[xLo, xHi]}
        yValues={points.map((pt) => pt.y)}
        yIncludeZero
        xLabel="만기 주가 ($/주)"
        yLabel="주당 손익 ($)"
        formatX={(v, s) => fmtDollar(v, s.step)}
        formatY={(v, s) => fmtDollar(v, s.step)}
        ariaLabel={`만기 페이오프 다이어그램: 가로축 만기 주가, 세로축 주당 손익. 현재가 ${fmtNumber(spot, 2)}달러, 손익분기점 ${breakevens.length > 0 ? breakevens.map((b) => `${fmtNumber(b, 2)}달러`).join(", ") : "구간 내 없음"}, 최대 이익 ${maxProfit === null ? "무제한" : `주당 ${fmtNumber(maxProfit, 2)}달러`}, 최대 손실 ${maxLoss === null ? "무제한" : `주당 ${fmtNumber(maxLoss, 2)}달러`}. 방향키로 만기 주가를 이동해 손익을 읽을 수 있습니다.`}
        onHover={setHoverX}
      >
        {({ sx, sy, left, right, top, bottom }) => {
          const curve = xyPath(points, sx, sy);
          const area = `${curve} L${sx(xHi).toFixed(1)},${sy(0).toFixed(1)} L${sx(xLo).toFixed(1)},${sy(0).toFixed(1)} Z`;
          return (
            <>
              <defs>
                <clipPath id={`${clipBase}-profit`}>
                  <rect x={left} y={top} width={right - left} height={Math.max(0, sy(0) - top)} />
                </clipPath>
                <clipPath id={`${clipBase}-loss`}>
                  <rect x={left} y={sy(0)} width={right - left} height={Math.max(0, bottom - sy(0))} />
                </clipPath>
              </defs>
              {/* Profit / loss regions: area between curve and zero,
                  split at the zero line. */}
              <path d={area} fill="var(--up)" opacity={0.13} clipPath={`url(#${clipBase}-profit)`} />
              <path d={area} fill="var(--down)" opacity={0.13} clipPath={`url(#${clipBase}-loss)`} />
              {/* Strike markers */}
              {strikes.map((strike, i) => (
                <g key={strike}>
                  <line
                    x1={sx(strike)} x2={sx(strike)} y1={top} y2={bottom}
                    stroke="var(--dim)" strokeWidth={1} strokeDasharray="2 3" opacity={0.75}
                  />
                  <text
                    x={sx(strike)} y={top + 12 + (i % 3) * 15}
                    textAnchor={sx(strike) > right - 64 ? "end" : sx(strike) < left + 64 ? "start" : "middle"}
                    fontSize={10.5} fill="var(--dim)" fontFamily="var(--font-mono)"
                  >
                    ${fmtNumber(strike, strike % 1 === 0 ? 0 : 2)}
                  </text>
                </g>
              ))}
              {/* Current spot */}
              <line
                x1={sx(spot)} x2={sx(spot)} y1={top} y2={bottom}
                stroke="var(--bronze)" strokeWidth={1.3} strokeDasharray="5 3"
              />
              <text
                x={sx(spot)} y={bottom - 6}
                textAnchor={sx(spot) > right - 76 ? "end" : sx(spot) < left + 76 ? "start" : "middle"}
                fontSize={11} fontWeight={700} fill="var(--bronze)"
              >
                현재가 ${fmtNumber(spot, spot % 1 === 0 ? 0 : 2)}
              </text>
              {/* Payoff curve, coloured by profit/loss side */}
              <path d={curve} fill="none" stroke="var(--up)" strokeWidth={2.4}
                strokeLinejoin="round" clipPath={`url(#${clipBase}-profit)`} />
              <path d={curve} fill="none" stroke="var(--down)" strokeWidth={2.4}
                strokeLinejoin="round" clipPath={`url(#${clipBase}-loss)`} />
              {/* Breakevens */}
              {breakevens.map((be) => (
                <g key={be}>
                  <circle cx={sx(be)} cy={sy(0)} r={4.5}
                    fill="var(--surface)" stroke="var(--text)" strokeWidth={1.8} />
                  <text
                    x={sx(be)} y={sy(0) + (sy(0) < top + 76 ? 18 : -10)}
                    textAnchor={sx(be) > right - 70 ? "end" : sx(be) < left + 70 ? "start" : "middle"}
                    fontSize={11} fontWeight={700} fill="var(--text)" fontFamily="var(--font-mono)"
                  >
                    ${fmtNumber(be, 2)}
                  </text>
                </g>
              ))}
              {/* Crosshair readout point */}
              <circle cx={sx(readoutX)} cy={sy(readoutY)} r={4}
                fill={readoutY >= 0 ? "var(--up)" : "var(--down)"}
                stroke="var(--surface)" strokeWidth={1.4} />
              {rightSlope > 0.01 && (
                <text x={right - 4} y={top + 14} textAnchor="end" fontSize={11}
                  fontWeight={700} fill="var(--up)">
                  이익 무제한 →
                </text>
              )}
              {rightSlope < -0.01 && (
                <text x={right - 4} y={bottom - 6} textAnchor="end" fontSize={11}
                  fontWeight={700} fill="var(--down)">
                  손실 무제한 →
                </text>
              )}
            </>
          );
        }}
      </XyPlot>
      <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 px-1 text-[11px] leading-snug text-[var(--dim)]">
        <li className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-4" style={{ background: "var(--up)", opacity: 0.35 }} />
          이익 구간
        </li>
        <li className="inline-flex items-center gap-1.5">
          <span aria-hidden className="inline-block h-2.5 w-4" style={{ background: "var(--down)", opacity: 0.35 }} />
          손실 구간
        </li>
        <li className="inline-flex items-center gap-1.5">
          <svg width="18" height="8" aria-hidden><line x1="0" x2="18" y1="4" y2="4" stroke="var(--bronze)" strokeWidth="1.3" strokeDasharray="5 3" /></svg>
          현재가
        </li>
        <li className="inline-flex items-center gap-1.5">
          <svg width="18" height="8" aria-hidden><line x1="0" x2="18" y1="4" y2="4" stroke="var(--dim)" strokeWidth="1" strokeDasharray="2 3" /></svg>
          행사가
        </li>
        <li className="inline-flex items-center gap-1.5">
          <svg width="14" height="14" aria-hidden>
            <circle cx="7" cy="7" r="4" fill="var(--surface)" stroke="var(--text)" strokeWidth="1.8" />
          </svg>
          손익분기점
        </li>
      </ul>
      <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 px-1 text-sm">
        <span>손익분기점{" "}
          <strong className="tnum">
            {breakevens.length > 0 ? breakevens.map((b) => `$${fmtNumber(b, 2)}`).join(" · ") : "구간 내 없음"}
          </strong>
        </span>
        <span>최대 이익{" "}
          <strong className="tnum">{maxProfit === null ? "무제한" : `$${fmtNumber(maxProfit, 2)}/주`}</strong>
        </span>
        <span>최대 손실{" "}
          <strong className="tnum">{maxLoss === null ? "무제한" : `$${fmtNumber(maxLoss, 2)}/주`}</strong>
        </span>
      </p>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        가로축은 현재가의 50%~160%와 모든 행사가를 포함하도록 넓힌 만기 주가 구간이며,
        곡선은 그 구간 끝까지 그립니다. 구간 밖에서는 기울기가 그대로 이어지므로
        무제한인 쪽은 화살표로 표시합니다. 손익은 프리미엄을 차감한 만기 시점 값입니다.
      </p>
    </figure>
  );
}

// ------------------------------------------------------------ derivatives tab

export function Derivatives() {
  const [spot, setSpot] = useState("100");
  const [strike, setStrike] = useState("100");
  const [days, setDays] = useState("30");
  const [vol, setVol] = useState("25");
  const [rate, setRate] = useState("4");
  const [divYield, setDivYield] = useState("0");
  const [optType, setOptType] = useState<"call" | "put">("call");
  const [marketPrice, setMarketPrice] = useState("");
  const [strategy, setStrategy] = useState("straddle");
  const [widthPct, setWidthPct] = useState("10");

  const S = toNum(spot); const K = toNum(strike); const dte = toNum(days);
  const volPct = toNum(vol); const ratePct = toNum(rate); const qPct = toNum(divYield);
  const valid = S !== null && S > 0 && K !== null && K > 0
    && dte !== null && dte > 0 && dte <= 3650
    && volPct !== null && volPct > 0 && volPct <= 500
    && ratePct !== null && ratePct >= -20 && ratePct <= 50
    && qPct !== null && qPct >= -20 && qPct <= 50;
  const input: BsInput | null = valid
    ? { S, K, T: dte / 365, vol: volPct / 100, rate: ratePct / 100, q: qPct / 100 }
    : null;
  const greeks = input ? bsGreeks(optType, input) : null;
  const market = toNum(marketPrice);
  const iv = input && market !== null && market > 0
    ? impliedVolPct(optType, { S: input.S, K: input.K, T: input.T, rate: input.rate, q: input.q }, market)
    : null;
  const width = toNum(widthPct);
  // Width cap keeps the lowest strategy strike (K - 2w) positive.
  const legs = input && width !== null && width > 0 && width < 50
    ? strategyLegs(strategy, input, width) : null;
  const netPremium = legs
    ? legs.filter((l) => l.kind !== "stock").reduce((s, l) => s + l.side * l.premium, 0)
    : null;

  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        옵션 체인 수집은 비활성입니다. 검증된 무료 공식 출처가 없어{" "}
        <strong>입력 기반 블랙–숄즈 계산기</strong>만 제공합니다.
        표시 가격은 시장 호가가 아니라 입력한 변동성 가정의 이론가이며, 실제 시장에서는
        내재변동성 스큐·수급·유동성이 가격을 정합니다. 종목 실무분석 탭에서는 저장된
        현재가·역사적 변동성·DGS3MO를 기본값으로 같은 계산을 할 수 있습니다.
      </p>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <NumField label="기초자산 가격 S ($)" value={spot} onChange={setSpot} />
        <NumField label="행사가 K ($)" value={strike} onChange={setStrike} />
        <NumField label="만기까지 일수" value={days} onChange={setDays} />
        <NumField label="변동성 σ (%/년)" value={vol} onChange={setVol} />
        <NumField label="무위험금리 r (%/년)" value={rate} onChange={setRate} />
        <NumField label="배당수익률 q (%/년)" value={divYield} onChange={setDivYield} />
        <div>
          <span className={labelCls}>옵션 종류</span>
          <div className="flex gap-1.5">
            <Chip label="콜" active={optType === "call"} onClick={() => setOptType("call")} />
            <Chip label="풋" active={optType === "put"} onClick={() => setOptType("put")} />
          </div>
        </div>
        <NumField label="시장 옵션 가격 ($) — IV 역산용" value={marketPrice} onChange={setMarketPrice} />
      </div>

      <Formula {...FORMULAS.blackScholesD} />
      <Formula {...FORMULAS.blackScholesPrice} />
      <Formula {...FORMULAS.greeks} />

      {!valid || !greeks ? (
        <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">
          가격·행사가는 양수, 만기는 1~3650일, 변동성은 0 초과 500% 이하, 금리·배당수익률은 -20~50%로 입력하세요. 음의 행사가·극단 수익률은 계산하지 않습니다.
        </p>
      ) : (
        <>
          <SectionTitle>이론가 · 그릭스</SectionTitle>
          <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-4">
            {[
              ["이론가", `$${fmtNumber(greeks.price, 2)}`],
              ["델타 Δ", fmtNumber(greeks.delta, 3)],
              ["감마 Γ", fmtNumber(greeks.gamma, 4)],
              ["베가 (IV 1%p)", `$${fmtNumber(greeks.vegaPerPp, 3)}`],
              ["세타 (1일)", `$${fmtNumber(greeks.thetaPerDay, 3)}`],
              ["로 (금리 1%p)", `$${fmtNumber(greeks.rhoPerPp, 3)}`],
              ["d1 / d2", `${fmtNumber(greeks.d1, 3)} / ${fmtNumber(greeks.d2, 3)}`],
              ["내재변동성 IV", market === null ? "시장 가격 입력 시 계산"
                : iv === null ? "역산 불가 (무차익 범위 밖)" : `${fmtNumber(iv, 1)}%`],
            ].map(([label, value]) => (
              <div key={label} className="bg-[var(--surface)] px-3 py-2.5">
                <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
                <p className="tnum mt-0.5 text-[16px] font-black">{value}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            시장 영향: 델타 {fmtNumber(greeks.delta, 3)}이면 주가가 $1 움직일 때 옵션 가치가
            약 ${fmtNumber(Math.abs(greeks.delta), 2)} {greeks.delta >= 0 ? "같은" : "반대"} 방향으로
            움직이고, 시장조성자의 델타 헤지 매매가 그 움직임을 증폭할 수 있습니다.
            세타 {fmtSigned(greeks.thetaPerDay, 3, "$/일")}는 시간 비용이라 매수자는 주가 움직임이
            이를 넘어야 수익이 납니다.
            {iv !== null && ` 입력한 시장 가격의 내재변동성은 ${fmtNumber(iv, 1)}%로, 가정한 변동성 ${fmtNumber(volPct, 1)}%와 비교하면 시장이 ${iv > (volPct ?? 0) ? "더 큰" : "더 작은"} 움직임을 가격에 넣고 있다는 뜻입니다.`}
          </p>

          <SectionTitle right={<span className="text-xs text-[var(--dim)]">프리미엄은 위 입력의 블랙–숄즈 이론가</span>}>
            전략 페이오프 (만기 기준)
          </SectionTitle>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="옵션 전략 선택">
            {STRATEGIES.map((s) => (
              <Chip key={s.id} label={s.label} active={strategy === s.id}
                onClick={() => setStrategy(s.id)} />
            ))}
          </div>
          <p className="mt-2 text-[13px] text-[var(--dim)]">
            {STRATEGIES.find((s) => s.id === strategy)?.desc}
          </p>
          <div className="mt-3 max-w-56">
            <NumField label="행사가 간격 (행사가 대비 %)" value={widthPct} onChange={setWidthPct} />
          </div>
          {legs && input ? (
            <>
              <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {legs.map((l, i) => (
                  <li key={i} className="flex flex-wrap gap-x-4 py-2 text-sm">
                    <span className="font-bold">
                      {l.kind === "stock" ? "주식" : l.kind === "call" ? "콜" : "풋"}{" "}
                      {l.side > 0 ? "매수" : "매도"}
                    </span>
                    <span className="tnum">
                      {l.kind === "stock" ? `매수가 $${fmtNumber(l.premium, 2)}` : `행사가 $${fmtNumber(l.strike, 2)}`}
                    </span>
                    {l.kind !== "stock" && (
                      <span className="tnum text-[var(--dim)]">프리미엄 ${fmtNumber(l.premium, 2)}/주</span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-sm">
                순 프리미엄{" "}
                <strong className="tnum">
                  {netPremium === null ? "—"
                    : netPremium >= 0 ? `지불 $${fmtNumber(netPremium, 2)}/주`
                    : `수령 $${fmtNumber(-netPremium, 2)}/주`}
                </strong>
                <span className="text-[var(--dim)]"> (주식 매수 대금 제외, 계약당 100주)</span>
              </p>
              <div className="mt-3">
                <PayoffChart legs={legs} spot={input.S} />
              </div>
              <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                페이오프는 만기 시점 손익만 그린 것으로, 만기 전 시간가치·내재변동성 변화와
                거래비용·조기 행사(미국형 옵션)를 반영하지 않습니다.
              </p>
            </>
          ) : (
            <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">
              행사가 간격은 0 초과 50% 미만으로 입력하세요 (가장 낮은 행사가가 양수여야 합니다).
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------ bond calculator

export interface CurvePoint { labelKo: string; years: number; current: number | null }

const DAY_MS = 86400000;

export function BondCalculator({ curve, curveDate }: { curve: CurvePoint[]; curveDate: string | null }) {
  const today = new Date().toISOString().slice(0, 10);
  const in10y = new Date(Date.now() + 10 * 365.25 * DAY_MS).toISOString().slice(0, 10);
  const [face, setFace] = useState("1000");
  const [coupon, setCoupon] = useState("4");
  const [settlement, setSettlement] = useState(today);
  const [maturity, setMaturity] = useState(in10y);
  const [freq, setFreq] = useState(2);
  const [yieldPct, setYieldPct] = useState("4.5");
  const [marketPrice, setMarketPrice] = useState("");

  const F = toNum(face); const cpn = toNum(coupon);
  const y = toNum(yieldPct); const mp = toNum(marketPrice);
  const settleDate = new Date(`${settlement}T00:00:00Z`);
  const maturityDate = new Date(`${maturity}T00:00:00Z`);
  const datesValid = Number.isFinite(settleDate.getTime())
    && Number.isFinite(maturityDate.getTime())
    && maturityDate.getTime() > settleDate.getTime();
  const yearsToMaturity = datesValid
    ? (maturityDate.getTime() - settleDate.getTime()) / (365.25 * DAY_MS) : null;
  const valid = F !== null && F > 0 && cpn !== null && cpn >= 0 && cpn <= 100
    && datesValid && y !== null && y > -90 && y <= 200;
  const result = valid
    ? bondMath(F, cpn, freq, y, settleDate, maturityDate) : null;
  const ytm = valid && mp !== null
    ? bondYtm(F, cpn, freq, mp, settleDate, maturityDate) : null;
  // Reference yield interpolated (linear in years) from stored curve.
  // FRED Treasury par yields are semiannual bond-equivalent; convert
  // to the selected payment frequency before applying.
  const curveYieldRaw = useMemo(() => {
    if (yearsToMaturity === null) return null;
    const pts = curve.filter((c) => c.current !== null)
      .map((c) => ({ years: c.years, value: c.current as number }))
      .sort((a, b) => a.years - b.years);
    if (pts.length === 0) return null;
    const first = pts[0]; const last = pts[pts.length - 1];
    if (!first || !last) return null;
    if (yearsToMaturity <= first.years) return first.value;
    if (yearsToMaturity >= last.years) return last.value;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]; const b = pts[i];
      if (a && b && yearsToMaturity <= b.years) {
        return a.value + (b.value - a.value)
          * (yearsToMaturity - a.years) / (b.years - a.years);
      }
    }
    return last.value;
  }, [curve, yearsToMaturity]);
  const curveYield = curveYieldRaw === null ? null
    : freq * ((1 + curveYieldRaw / 100 / 2) ** (2 / freq) - 1) * 100;
  const scenarios = valid && result
    ? [-200, -100, -50, 50, 100, 200].map((bp) => {
        const m = bondMath(F, cpn, freq, y + bp / 100, settleDate, maturityDate);
        return {
          bp, clean: m.clean,
          changePct: (m.clean / result.clean - 1) * 100,
        };
      })
    : [];

  return (
    <div className="mt-6">
      <SectionTitle right={
        <span className="text-xs text-[var(--dim)]">
          기준 곡선 {curveDate ?? "—"} (저장된 FRED 국채 금리)
        </span>
      }>
        채권 계산기 — 가격 · 듀레이션 · 볼록성
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        개별 채권 실시간 호가가 없어 <strong>입력 기반 계산기</strong>입니다.
        쿠폰 일정은 만기에서 거꾸로 생성하고, 결제일이 쿠폰 사이면 경과이자를
        실제 일수 기준으로 계산해 클린 가격과 더티 가격(실제 결제 금액)을 구분합니다.
        월말 조정·휴일 조정은 반영하지 않습니다. 수익률 기본값은 위 국채 곡선에서
        만기 보간한 값(반기 복리 기준을 선택한 지급 횟수로 환산)으로 바꿀 수 있고,
        신용 스프레드가 있는 회사채는 그만큼 수익률을 높여 입력해야 합니다.
      </p>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <NumField label="액면가 ($)" value={face} onChange={setFace} />
        <NumField label="쿠폰 금리 (%/년)" value={coupon} onChange={setCoupon} />
        <label className="block">
          <span className={labelCls}>결제일</span>
          <input type="date" value={settlement} aria-label="결제일"
            className={inputCls} onChange={(e) => setSettlement(e.target.value)} />
        </label>
        <label className="block">
          <span className={labelCls}>만기일</span>
          <input type="date" value={maturity} aria-label="만기일"
            className={inputCls} onChange={(e) => setMaturity(e.target.value)} />
        </label>
        <div>
          <span className={labelCls}>쿠폰 지급</span>
          <div className="flex gap-1.5">
            <Chip label="연 1회" active={freq === 1} onClick={() => setFreq(1)} />
            <Chip label="반기" active={freq === 2} onClick={() => setFreq(2)} />
            <Chip label="분기" active={freq === 4} onClick={() => setFreq(4)} />
          </div>
        </div>
        <NumField label="만기수익률 YTM (%/년)" value={yieldPct} onChange={setYieldPct} />
        <NumField label="시장 클린 가격 ($) — YTM 역산용" value={marketPrice} onChange={setMarketPrice} />
        <div>
          <span className={labelCls}>곡선 보간 수익률 (지급 횟수 환산)</span>
          <p className="tnum py-2 text-sm font-bold">
            {curveYield === null ? "—" : `${fmtNumber(curveYield, 2)}%`}
            {curveYieldRaw !== null && freq !== 2 && (
              <span className="font-medium text-[var(--dim)]">
                {" "}(반기 기준 {fmtNumber(curveYieldRaw, 2)}%)
              </span>
            )}
            {curveYield !== null && (
              <button type="button"
                className="ml-2 border border-[var(--border-strong)] px-2 py-1 text-[12px] font-bold"
                onClick={() => setYieldPct(curveYield.toFixed(2))}>
                적용
              </button>
            )}
          </p>
        </div>
      </div>

      <Formula {...FORMULAS.bondPrice} />
      <Formula {...FORMULAS.durationConvexity} />

      {!valid || !result ? (
        <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">
          액면가는 양수, 쿠폰은 0~100%, 만기일은 결제일보다 뒤, 수익률은 -90% 초과 200% 이하로 입력하세요.
        </p>
      ) : (
        <>
          <p className="mt-3 text-[13px] text-[var(--dim)]">
            잔존 만기 {fmtNumber(yearsToMaturity, 2)}년 · 남은 쿠폰 {result.periods}회 ·
            직전 쿠폰일 {result.prevCoupon.toISOString().slice(0, 10)} ·
            다음 쿠폰일 {result.nextCoupon.toISOString().slice(0, 10)} ·
            경과 {result.elapsedDays}일 / 쿠폰 기간 {result.periodDays}일
          </p>
          <div className="mt-2 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-4">
            {[
              ["클린 가격", `$${fmtNumber(result.clean, 2)}`],
              ["경과이자", `$${fmtNumber(result.accrued, 2)}`],
              ["더티 가격 (결제 금액)", `$${fmtNumber(result.dirty, 2)}`],
              ["액면 대비 (클린)", `${fmtNumber(result.clean / F * 100, 2)}`],
              ["맥컬레이 듀레이션", result.macaulay === null ? "—" : `${fmtNumber(result.macaulay, 2)}년`],
              ["수정 듀레이션", fmtNumber(result.modified, 2)],
              ["볼록성", fmtNumber(result.convexity, 2)],
              ["DV01 (1bp당)", result.modified === null ? "—"
                : `$${fmtNumber(result.modified * result.dirty * 0.0001, 3)}`],
              ["현재수익률", result.clean > 0 ? `${fmtNumber(F * cpn / 100 / result.clean * 100, 2)}%` : "—"],
              ["시장 클린가 기준 YTM", mp === null ? "시장 가격 입력 시 계산"
                : ytm === null ? "역산 불가" : `${fmtNumber(ytm, 2)}%`],
            ].map(([label, value]) => (
              <div key={label} className="bg-[var(--surface)] px-3 py-2.5">
                <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
                <p className="tnum mt-0.5 text-[16px] font-black">{value}</p>
              </div>
            ))}
          </div>
          <h3 className="mt-4 text-sm font-black">금리 시나리오 — 클린 가격 변화</h3>
          <ul className="mt-1 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {scenarios.map((sc) => (
              <li key={sc.bp} className="flex flex-wrap gap-x-5 py-2 text-sm">
                <span className="tnum w-24 font-bold">{sc.bp > 0 ? `+${sc.bp}` : sc.bp}bp</span>
                <span className="tnum">클린 가격 ${fmtNumber(sc.clean, 2)}</span>
                <span className={sc.changePct >= 0 ? "tnum font-bold text-[var(--up)]" : "tnum font-bold text-[var(--down)]"}>
                  {fmtSigned(sc.changePct, 2, "%")}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            시장 영향: 수정 듀레이션 {fmtNumber(result.modified, 2)}이면 금리가 1%p 오를 때
            가격이 약 {fmtNumber(result.modified, 1)}% 내리는 구조입니다. 만기가 길고 쿠폰이
            낮을수록 듀레이션이 커져, 같은 금리 변화에도 채권·고배수 주식 같은 장기 자산이
            더 크게 흔들립니다. 볼록성이 양수라 금리 하락 시 가격 상승폭이 상승 시 하락폭보다
            조금 더 큽니다.
          </p>
        </>
      )}
    </div>
  );
}
