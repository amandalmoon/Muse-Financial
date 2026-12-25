import type { ApiResponse } from "./api";
import type { api } from "./api";

// getDashboard/getAlerts are version-token gated (P0-2): the full
// payload variant is what screens render; the unchanged variant is
// resolved to the cached payload in query-scope.ts.
export type Dashboard = Extract<ApiResponse<typeof api, "getDashboard">, { unchanged: false }>;
export type AlertsData = Extract<ApiResponse<typeof api, "getAlerts">, { unchanged: false }>;
export type Indicator = Dashboard["indicators"][number];
export type Quote = Dashboard["quotes"][number];
export type NewsItem = Dashboard["news"][number];
export type PolicyEvent = Dashboard["policy"][number];
export type ProviderStatus = Dashboard["providers"][number];
export type SecState = ApiResponse<typeof api, "getState">;
export type NewsDetail = ApiResponse<typeof api, "getNewsDetail">;
export type Analysis = ApiResponse<typeof api, "getAnalysis">;
export type DataCatalog = ApiResponse<typeof api, "getDataCatalog">;

export const CATEGORY_LABELS: Record<string, string> = {
  markets: "미국 증시",
  macro: "거시경제",
  monetary: "통화정책",
  politics: "미국 정치",
  world: "국제정세",
  companies: "기업·산업",
  risk: "금융시장 위험",
};

export const VERIFICATION_LABELS: Record<string, { label: string; description: string }> = {
  PRIMARY_VERIFIED: { label: "공식 원자료 확인", description: "공식 발표·원문을 직접 확인" },
  INDEPENDENTLY_CORROBORATED: { label: "독립 교차검증", description: "독립 출처 2곳 이상 일치" },
  SINGLE_SOURCE: { label: "단일 출처", description: "한 출처의 보도" },
  CONFLICT: { label: "출처 간 충돌", description: "출처마다 내용이 다름" },
  UNVERIFIED: { label: "미검증", description: "아직 검증되지 않음" },
};

export const POLICY_KIND_LABELS: Record<string, string> = {
  executive_order: "행정명령",
  rule: "연방 규제 (최종 규칙)",
  proposed_rule: "규칙안 (의견 수렴)",
  notice: "연방 고시",
  presidential: "대통령 문서",
  fed_monetary: "연준 통화정책 발표",
  fed_release: "연준 보도자료",
  fomc: "FOMC 회의",
  fomc_minutes: "FOMC 의사록",
  bill: "의회 법안",
};

const kstDateTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const kstFull = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function fmtKst(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return kstDateTime.format(date);
}

export function fmtKstFull(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return kstFull.format(date);
}

export function fmtDateOnly(value: string | null | undefined): string {
  if (!value) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).format(date);
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const diffMin = Math.round((Date.now() - then) / 60000);
  if (diffMin < 1) return "방금";
  if (diffMin < 60) return `${diffMin}분 전`;
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}일 전`;
  return fmtDateOnly(iso);
}

export function fmtNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function fmtSigned(value: number | null | undefined, digits = 2, suffix = ""): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${fmtNumber(value, digits)}${suffix}`;
}

// Headline figure per series: index levels are shown with their derived
// year-over-year rate (labeled as computed), payroll as the monthly change
// in thousands, yields/spreads as the level itself — never conflated.
export interface Headline {
  main: string;
  sub: string;
  delta: number | null;
  deltaLabel: string;
}

export function indicatorHeadline(ind: Indicator): Headline {
  const { seriesId, latestValue, changeAbs, changePct, yoyPct } = ind;
  if (latestValue === null) {
    return { main: "데이터 없음", sub: "아직 수집되지 않음", delta: null, deltaLabel: "" };
  }
  if (["CUSR0000SA0", "CUSR0000SA0L1E", "WPSFD49207", "PCE_PRICE_M", "CORE_PCE_PRICE_M"].includes(seriesId)) {
    return {
      main: yoyPct !== null ? `전년동월비 ${fmtSigned(yoyPct, 1, "%")}` : fmtNumber(latestValue, 1),
      sub: `지수 ${fmtNumber(latestValue, 1)} (${ind.unit}) · 상승률은 지수에서 계산`,
      delta: changePct,
      deltaLabel: `전월비 ${fmtSigned(changePct, 2, "%")}`,
    };
  }
  if (seriesId === "CES0000000001") {
    return {
      main: changeAbs !== null ? `전월 대비 ${fmtSigned(changeAbs, 0, "천 명")}` : fmtNumber(latestValue, 0),
      sub: `고용 수준 ${fmtNumber(latestValue, 0)}천 명`,
      delta: changeAbs,
      deltaLabel: "전월 대비 변화",
    };
  }
  if (seriesId === "TOTAL_PUBLIC_DEBT") {
    return {
      main: `${fmtNumber(latestValue / 1e12, 2)}조 달러`,
      sub: "연방 총 공공부채 (원본 달러 단위에서 환산)",
      delta: changeAbs !== null ? changeAbs / 1e9 : null,
      deltaLabel: `전일 대비 ${changeAbs !== null ? fmtSigned(changeAbs / 1e9, 1, "십억 달러") : "—"}`,
    };
  }
  if (seriesId === "WALCL") {
    return {
      main: `${fmtNumber(latestValue / 1e6, 2)}조 달러`,
      sub: "연준 총자산 (백만 달러 단위에서 환산)",
      delta: changePct,
      deltaLabel: `전주비 ${fmtSigned(changePct, 2, "%")}`,
    };
  }
  if (seriesId === "M2SL") {
    return {
      main: `${fmtNumber(latestValue / 1000, 2)}조 달러`,
      sub: "M2 통화량 (십억 달러 단위에서 환산)",
      delta: yoyPct,
      deltaLabel: `전년동월비 ${fmtSigned(yoyPct, 1, "%")}`,
    };
  }
  if (["PERSONAL_INCOME_M", "DISPOSABLE_INCOME_M", "PCE_LEVEL_M"].includes(seriesId)) {
    return {
      main: `${fmtNumber(latestValue / 1e6, 2)}조 달러`,
      sub: `${ind.unit}에서 환산`,
      delta: changePct,
      deltaLabel: `전월비 ${fmtSigned(changePct, 2, "%")}`,
    };
  }
  if (seriesId === "ICSA") {
    return {
      main: `${fmtNumber(latestValue / 10000, 1)}만 건`,
      sub: `신규 실업수당 청구 ${fmtNumber(latestValue, 0)}건`,
      delta: changeAbs !== null ? changeAbs / 10000 : null,
      deltaLabel: `전주 대비 ${changeAbs !== null ? fmtSigned(changeAbs / 10000, 1, "만 건") : "—"}`,
    };
  }
  const digits = ind.unit === "%" || ind.unit === "%p" ? 2 : latestValue >= 1000 ? 0 : 2;
  const suffix = ind.unit === "%" ? "%" : ind.unit === "%p" ? "%p" : "";
  const deltaSuffix = ind.unit === "%" || ind.unit === "%p" ? "%p" : "";
  return {
    main: `${fmtNumber(latestValue, digits)}${suffix}`,
    sub:
      ind.unit === "%"
        ? "수익률·비율 수준 (변화는 %p로 표시)"
        : ind.unit === "%p"
          ? "백분율포인트 수준"
          : ind.unit,
    delta: changeAbs,
    deltaLabel:
      changeAbs !== null
        ? `직전 대비 ${fmtSigned(changeAbs, digits, deltaSuffix)}`
        : "",
  };
}

export function isStale(ind: Indicator): boolean {
  if (!ind.updatedAt) return true;
  const ageMs = Date.now() - new Date(ind.updatedAt).getTime();
  const budget =
    ind.frequency === "daily"
      ? 3 * 24 * 3600 * 1000
      : ind.frequency === "weekly"
        ? 10 * 24 * 3600 * 1000
        : ind.frequency === "quarterly"
          ? 120 * 24 * 3600 * 1000
          : 45 * 24 * 3600 * 1000;
  return ageMs > budget;
}

export function providerState(p: ProviderStatus): { label: string; tone: "ok" | "bad" | "dim" | "warn" } {
  // Stage 4: an open circuit is a delay notice (last success +
  // retry time), never a loading error — stored data keeps serving.
  if (p.circuitState === "open") {
    return { label: `수집 일시 중단 (연속 실패 ${p.consecutiveFailures}회) · 마지막 성공 ${p.lastSuccessAt ? relativeTime(p.lastSuccessAt) : "없음"} · 재시도 ${p.circuitRetryAt ? fmtKst(p.circuitRetryAt) : ""} 이후`, tone: "warn" };
  }
  if (p.needsKey && !p.keyConfigured) return { label: "미연결 (키 필요)", tone: "dim" };
  if (!p.lastAttemptAt) {
    return p.connector
      ? { label: "커넥터 연결됨 · 수집 전", tone: "warn" }
      : { label: "아직 수집 안 함", tone: "dim" };
  }
  if (
    p.connector &&
    !p.lastError &&
    (!p.lastSuccessAt || new Date(p.lastAttemptAt) > new Date(p.lastSuccessAt)) &&
    Date.now() - new Date(p.lastAttemptAt).getTime() < 30 * 60 * 1000
  ) {
    return { label: "커넥터 수집 중", tone: "warn" };
  }
  if (p.lastError && (!p.lastSuccessAt || new Date(p.lastAttemptAt) > new Date(p.lastSuccessAt))) {
    // Freshness budget aligns with the banner/quality audit (48h):
    // a recent failure with a fresh stored success (incl. fallback
    // sources) is degraded (warn), not an outage. bad is reserved
    // for no success or success older than the budget, so the top
    // alert only fires when displayed data is actually stale.
    const successAgeH = p.lastSuccessAt
      ? (Date.now() - new Date(p.lastSuccessAt).getTime()) / 3600000 : null;
    if (successAgeH !== null && successAgeH <= 48) {
      return { label: "최근 수집 실패 · 저장본 신선 (대체 출처 보완 가능)", tone: "warn" };
    }
    return { label: p.lastSuccessAt ? "수집 실패 · 데이터 오래됨" : "수집 실패", tone: "bad" };
  }
  if (p.lastSuccessAt) {
    const ageH = (Date.now() - new Date(p.lastSuccessAt).getTime()) / 3600000;
    if (ageH > 48) return { label: "오래된 데이터", tone: "warn" };
    return { label: "연결됨", tone: "ok" };
  }
  return { label: "대기 중", tone: "dim" };
}

// Event times are often known only to the day. A date-only value must
// render as a date, never as a fabricated clock time.
export function fmtEventTime(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [, m = "1", d = "1"] = value.split("-");
    return `${Number(m)}월 ${Number(d)}일`;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${fmtKst(value)} (한국 시간)`;
}
