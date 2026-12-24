// Per-job freshness SLA for collection jobs. The SLA is the maximum
// acceptable age of the last *successful* run before the job is
// reported as breaching in alerts and on the operations screen. It is
// deliberately looser than the collection cadence (a missed cycle is
// noise; several missed cycles are an outage), and it is a reporting
// threshold only — it never changes collection behavior.

export interface JobSla {
  labelKo: string;
  slaMinutes: number;
  /** Only evaluate while the US market is in regular hours. */
  marketHoursOnly?: boolean;
  /** Skip evaluation on Sat/Sun (ET) — the source publishes weekdays. */
  weekdaysOnly?: boolean;
  cadenceKo: string;
}

export const JOB_SLA: Record<string, JobSla> = {
  quotes: {
    labelKo: "시세 수집", slaMinutes: 20, marketHoursOnly: true,
    cadenceKo: "정규장 5분",
  },
  news: {
    labelKo: "뉴스 수집", slaMinutes: 4 * 60,
    cadenceKo: "정규장 1시간 · 장외 3시간",
  },
  "fed-rss": {
    labelKo: "연준 RSS", slaMinutes: 60, cadenceKo: "30분",
  },
  politics: {
    labelKo: "정치·입법 수집", slaMinutes: 4 * 60, cadenceKo: "2시간",
  },
  calendar: {
    labelKo: "경제 일정", slaMinutes: 36 * 60, cadenceKo: "일 1회 수준",
  },
  "quality-audit": {
    labelKo: "데이터 품질 감사", slaMinutes: 36 * 60, cadenceKo: "일 1회 수준",
  },
  fred: {
    labelKo: "FRED 지표", slaMinutes: 36 * 60, cadenceKo: "일 최대 2회",
  },
  releases: {
    labelKo: "공식 발표 수집", slaMinutes: 36 * 60, cadenceKo: "15분 게이트",
  },
  sec: {
    labelKo: "SEC 공시·재무", slaMinutes: 3 * 60, weekdaysOnly: true,
    cadenceKo: "평일 30분 게이트",
  },
  weekly: {
    labelKo: "주간 수집", slaMinutes: 8 * 24 * 60, cadenceKo: "주 1회",
  },
};

/**
 * Canonical last-success for a job: the latest of the job-state
 * timestamp (survives operation_runs pruning/retention), the latest
 * succeeded run, and any job-specific proof (e.g. the weekly report
 * snapshot). Screens, alerts and verification must all read this
 * one definition — reading runs alone made weekly look like it had
 * never succeeded after its run row aged out of the recent window.
 */
export function canonicalLastSuccess(
  ...candidates: (Date | null | undefined)[]
): Date | null {
  let best: Date | null = null;
  for (const candidate of candidates) {
    if (candidate && (!best || candidate.getTime() > best.getTime())) {
      best = candidate;
    }
  }
  return best;
}

export function formatAgeKo(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 0) return "—";
  if (minutes < 90) return `${Math.round(minutes)}분`;
  if (minutes < 48 * 60) return `${(minutes / 60).toFixed(1)}시간`;
  return `${(minutes / (24 * 60)).toFixed(1)}일`;
}

export interface SlaEvaluation {
  jobKey: string;
  labelKo: string;
  slaMinutes: number;
  cadenceKo: string;
  lastSuccessAt: string | null;
  ageMinutes: number | null;
  /** age / SLA; >1 is a breach. Null when no success is recorded. */
  ratio: number | null;
  breached: boolean;
  autoPaused: boolean;
  consecutiveFailures: number;
  pausedUntil: string | null;
  detailKo: string;
}

export function evaluateSla(input: {
  jobKey: string;
  lastSuccessAt: Date | null;
  enabled: boolean;
  autoPaused: boolean;
  consecutiveFailures: number;
  pausedUntil: Date | null;
  now: Date;
  marketOpen: boolean;
}): SlaEvaluation | null {
  const sla = JOB_SLA[input.jobKey];
  if (!sla || !input.enabled) return null;
  if (sla.marketHoursOnly && !input.marketOpen) return null;
  if (sla.weekdaysOnly) {
    const etDay = new Date(
      input.now.toLocaleString("en-US", { timeZone: "America/New_York" }),
    ).getDay();
    if (etDay === 0 || etDay === 6) return null;
  }
  const ageMinutes = input.lastSuccessAt
    ? (input.now.getTime() - input.lastSuccessAt.getTime()) / 60_000
    : null;
  const ratio = ageMinutes !== null ? ageMinutes / sla.slaMinutes : null;
  const breached = ageMinutes === null || ageMinutes > sla.slaMinutes;
  const parts: string[] = [];
  if (ageMinutes === null) {
    parts.push("성공 기록이 없습니다");
  } else {
    parts.push(
      `마지막 성공 ${formatAgeKo(ageMinutes)} 전 (SLA ${formatAgeKo(sla.slaMinutes)}, 수집 주기 ${sla.cadenceKo})`,
    );
  }
  if (input.autoPaused) {
    parts.push(
      input.pausedUntil && input.pausedUntil.getTime() > input.now.getTime()
        ? `반복 실패 ${input.consecutiveFailures}회로 자동 일시정지 중 · ${input.pausedUntil.toISOString()} 이후 half-open 재시도 1회 허용`
        : `반복 실패 ${input.consecutiveFailures}회로 자동 일시정지 중 · 다음 실행에서 half-open 재시도 1회 허용`,
    );
  } else if (input.consecutiveFailures > 0) {
    parts.push(`연속 실패 ${input.consecutiveFailures}회`);
  }
  return {
    jobKey: input.jobKey,
    labelKo: sla.labelKo,
    slaMinutes: sla.slaMinutes,
    cadenceKo: sla.cadenceKo,
    lastSuccessAt: input.lastSuccessAt?.toISOString() ?? null,
    ageMinutes,
    ratio,
    breached,
    autoPaused: input.autoPaused,
    consecutiveFailures: input.consecutiveFailures,
    pausedUntil: input.pausedUntil?.toISOString() ?? null,
    detailKo: parts.join(" · "),
  };
}
