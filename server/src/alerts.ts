// Stage 2 of the personal-terminal goal: realtime awareness without a
// paid feed. Collection cadences stay as they are (quotes every 5
// minutes in market hours via the Finnhub connector agent task, news
// hourly in hours) because shortening them multiplies agent-task credit
// use — the failure mode that stalled collection in Dec 2026. Instead
// the open page re-reads stored data every minute and this module
// derives alerts from stored rows only: large moves in index ETFs /
// core / watchlist quotes, important unread news, indicator/FOMC/
// earnings releases that are imminent or just passed, and stale quote
// collection during market hours. No external calls, no invented data.
//
// Classification (market-cap + liquidity grades, universe.ts) is
// applied here: the user's base price-move threshold is multiplied by
// grade (core ×1, extended ×1.5, watch ×2; excluded/unclassified only
// when watchlisted), earnings alerts cover core-grade companies plus
// the watchlist (collapsed into one summary when many are imminent),
// and per-grade breadth from the latest daily bars is returned with
// grade-appropriate weighting (cap weight for core only).
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { alertsDataVersion } from "./data-version";
import { gradePolicy, loadGradeSnapshot, type Grade } from "./universe";
import { canonicalLastSuccess, evaluateSla, JOB_SLA } from "./job-sla";
import { SNAPSHOT_DEFS } from "./snapshot-cache";

export interface MarketStateLike {
  open: boolean;
  labelKo: string;
  etDate: string;
}

const SETTINGS_KEY = "alert_settings_v1";
const SEEN_KEY = "alert_seen_v1";

const settingsSchema = z.object({
  priceMovePct: z.number().min(0.5).max(20),
  newsImportance: z.number().int().min(1).max(5),
  releaseLeadHours: z.number().int().min(1).max(168),
});
type AlertSettings = z.infer<typeof settingsSchema>;
const DEFAULT_SETTINGS: AlertSettings = {
  priceMovePct: 2,
  newsImportance: 4,
  releaseLeadHours: 24,
};

const alertSchema = z.object({
  id: z.string(),
  kind: z.enum(["price", "news", "release", "stale", "sla"]),
  titleKo: z.string(),
  detailKo: z.string(),
  atIso: z.string().nullable(),
  seen: z.boolean(),
  // Navigation hints for the client; null when not applicable.
  symbol: z.string().nullable(),
  newsId: z.number().nullable(),
  // Classification applied to this alert (grade label and the effective
  // price-move threshold after the grade multiplier); null otherwise.
  gradeLabelKo: z.string().nullable(),
  thresholdPct: z.number().nullable(),
});

const alertsData = z.object({
  generatedAt: z.string(),
  marketOpen: z.boolean(),
  marketLabelKo: z.string(),
  quoteAsOf: z.string().nullable(),
  settings: settingsSchema,
  alerts: z.array(alertSchema),
  unseenCount: z.number(),
  // Per-grade market breadth from the latest stored daily bars, read
  // with grade-appropriate methods (cap weight for core only, median
  // only when the sample is at least 5).
  gradeBreadth: z.object({
    asOfDate: z.string().nullable(),
    rows: z.array(z.object({
      grade: z.string(),
      labelKo: z.string(),
      count: z.number(),
      advancers: z.number(),
      decliners: z.number(),
      medianRet1d: z.number().nullable(),
      capRet1d: z.number().nullable(),
      methodKo: z.string(),
    })),
  }),
});
type AlertsDataFull = z.infer<typeof alertsData>;
// Poll response (P0-2): pass the previous version as ifVersion to get
// { unchanged: true, version } instead of the full alerts payload
// when nothing alerts derive from has changed (2-minute time bucket
// included for wall-clock-derived text; see data-version.ts).
const alertsResponse = z.union([
  z.object({ unchanged: z.literal(true), version: z.string() }),
  alertsData.extend({ unchanged: z.literal(false), version: z.string() }),
]);
type AlertsResponse = z.infer<typeof alertsResponse>;

async function readSetting(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

async function writeSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  await ctx
    .db<typeof schema>()
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

async function loadSettings(ctx: Ctx): Promise<AlertSettings> {
  const raw = await readSetting(ctx, SETTINGS_KEY);
  if (!raw) return DEFAULT_SETTINGS;
  try {
    const parsed = settingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

async function loadSeen(ctx: Ctx): Promise<Set<string>> {
  const raw = await readSetting(ctx, SEEN_KEY);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [],
    );
  } catch {
    return new Set();
  }
}

const fmtSignedPct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
const VERIFICATION_KO: Record<string, string> = {
  PRIMARY_VERIFIED: "공식 원자료 확인",
  INDEPENDENTLY_CORROBORATED: "독립 교차검증",
  SINGLE_SOURCE: "단일 출처",
  CONFLICT: "출처 간 충돌",
  UNVERIFIED: "미검증",
};
const fmtLead = (ms: number) => {
  const min = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  return min >= 120 ? `${(min / 60).toFixed(1)}시간` : `${min}분`;
};

export function createAlertActions(deps: { marketState: () => MarketStateLike }) {
  async function buildAlerts(ctx: Ctx): Promise<AlertsDataFull> {
    const db = ctx.db<typeof schema>();
    const now = new Date();
    const market = deps.marketState();
    const [settings, seen, quoteRows, newsRows, stateRows, calendarRows, watchRows, snapshot] = await Promise.all([
      loadSettings(ctx),
      loadSeen(ctx),
      db.select().from(schema.quotes),
      db
        .select()
        .from(schema.newsEvents)
        .orderBy(desc(schema.newsEvents.updatedAt))
        .limit(60),
      db.select().from(schema.userState),
      db.select().from(schema.calendarEvents),
      db.select().from(schema.watchlist),
      loadGradeSnapshot(ctx),
    ]);
    const watchTickers = new Set(watchRows.map((w) => w.ticker.toUpperCase()));
    const readIds = new Set(stateRows.filter((s) => s.read).map((s) => s.eventId));
    const alerts: z.infer<typeof alertSchema>[] = [];

    // Price moves: index ETFs, core stocks and watchlist only — sector
    // ETFs moving is routine and would drown the signal. The threshold
    // is grade-scaled: smaller/less liquid grades move more on noise,
    // so the same percent means less there. Excluded/unclassified
    // stocks alert only when the user watchlisted them.
    let quoteAsOf: string | null = null;
    for (const q of quoteRows) {
      if (q.asOf && (!quoteAsOf || q.asOf > quoteAsOf)) quoteAsOf = q.asOf;
      if (!["index", "stock", "watchlist"].includes(q.groupName)) continue;
      if (q.changePercent === null) continue;
      const gradeInfo = snapshot.bySymbol.get(q.symbol.toUpperCase());
      const isWatch = q.groupName === "watchlist" || watchTickers.has(q.symbol.toUpperCase());
      let multiplier: number;
      let gradeLabelKo: string;
      if (q.groupName === "index") {
        multiplier = 1;
        gradeLabelKo = "지수 ETF";
      } else if (gradeInfo) {
        const policyMultiplier = gradePolicy(gradeInfo.grade).alertMultiplier;
        if (policyMultiplier === null && !isWatch) continue;
        multiplier = policyMultiplier ?? 2;
        gradeLabelKo = gradeInfo.gradeLabelKo;
      } else {
        // Universe-out stock/ETF: no grade exists, keep the base rule.
        multiplier = 1;
        gradeLabelKo = "유니버스 외";
      }
      const thresholdPct = settings.priceMovePct * multiplier;
      if (Math.abs(q.changePercent) < thresholdPct) continue;
      const day = (q.asOf ?? now.toISOString()).slice(0, 10);
      alerts.push({
        id: `price:${q.symbol}:${day}`,
        kind: "price",
        titleKo: `${q.symbol} ${fmtSignedPct(q.changePercent)}`,
        detailKo: `${q.labelKo} · ${gradeLabelKo} · 전일 대비 ${fmtSignedPct(q.changePercent)} (기준 ±${thresholdPct.toFixed(1)}% = 기본 ${settings.priceMovePct}% × ${multiplier})${q.asOf ? ` · 시세 기준 ${q.asOf}` : ""}`,
        atIso: q.asOf,
        seen: false,
        symbol: q.symbol,
        newsId: null,
        gradeLabelKo,
        thresholdPct,
      });
    }

    // Stale collection: market open but the newest stored quote is old.
    if (market.open) {
      const ageMin = quoteAsOf
        ? (now.getTime() - new Date(quoteAsOf).getTime()) / 60_000
        : null;
      if (ageMin === null || ageMin > 20) {
        alerts.push({
          id: `stale:quotes:${market.etDate}`,
          kind: "stale",
          titleKo: "시세 수집 지연",
          detailKo:
            ageMin === null
              ? "정규장 중인데 저장된 시세 기준 시각이 없습니다. 출처·설정에서 시세 작업 상태를 확인하세요."
              : `정규장 중인데 최신 시세가 ${Math.round(ageMin)}분 전 기준입니다 (수집 주기 5분). 출처·설정에서 시세 작업 상태를 확인하세요.`,
          atIso: quoteAsOf,
          seen: false,
          symbol: null,
          newsId: null,
          gradeLabelKo: null,
          thresholdPct: null,
        });
      }
    }

    // Important unread news from the last 48 hours.
    const newsCutoff = now.getTime() - 48 * 3600_000;
    for (const n of newsRows) {
      if (n.importance < settings.newsImportance) continue;
      if (n.updatedAt.getTime() < newsCutoff) continue;
      if (readIds.has(n.id)) continue;
      alerts.push({
        id: `news:${n.id}:${n.updatedAt.toISOString()}`,
        kind: "news",
        titleKo: n.titleKo,
        detailKo: `중요도 ${n.importance}/5 · ${VERIFICATION_KO[n.verificationLevel] ?? n.verificationLevel} · 아직 읽지 않음`,
        atIso: n.updatedAt.toISOString(),
        seen: false,
        symbol: null,
        newsId: n.id,
        gradeLabelKo: null,
        thresholdPct: null,
      });
    }

    // Releases: imminent within the lead window, or just passed (2h),
    // so the user sees both "곧 발표" and "방금 발표". Earnings scope
    // follows the classification: core-grade companies plus the user's
    // watchlist (any grade). Vendor earnings lists cover the whole
    // market; alerting on extended/watch names the user does not track
    // would drown the signal. When many core earnings are imminent
    // (earnings season), they collapse into one summary alert.
    const leadMs = settings.releaseLeadHours * 3600_000;
    const seenRelease = new Set<string>();
    const earningsAlerts: z.infer<typeof alertSchema>[] = [];
    for (const ev of calendarRows) {
      if (!["indicator", "fomc", "fomc_minutes", "earnings"].includes(ev.kind)) continue;
      let earningsGradeLabel: string | null = null;
      let earningsTicker: string | null = null;
      if (ev.kind === "earnings") {
        earningsTicker = (ev.id.split(":")[1] ?? "").toUpperCase();
        const gradeInfo = snapshot.bySymbol.get(earningsTicker);
        const isWatch = watchTickers.has(earningsTicker);
        if (!isWatch && gradeInfo?.grade !== "core") continue;
        earningsGradeLabel = isWatch && gradeInfo?.grade !== "core"
          ? `관심 종목${gradeInfo ? ` · ${gradeInfo.gradeLabelKo}` : ""}`
          : "핵심급";
      }
      let atIso: string | null = ev.startsAtUtc;
      let whenKo: string | null = null;
      if (ev.startsAtUtc) {
        const diffMs = new Date(ev.startsAtUtc).getTime() - now.getTime();
        if (diffMs > leadMs || diffMs < -2 * 3600_000) continue;
        whenKo =
          diffMs >= 0
            ? `${fmtLead(diffMs)} 후 발표 예정`
            : `${fmtLead(diffMs)} 전 발표 시각 경과`;
      } else if (ev.eventDate === market.etDate) {
        whenKo = "오늘(동부) 예정 · 시각 미확정";
      } else {
        continue;
      }
      // Same release can be stored twice (FRED + BLS paths).
      const dedupeKey = `${ev.eventDate}|${ev.relatedSeries ?? ev.titleKo}`;
      if (seenRelease.has(dedupeKey)) continue;
      seenRelease.add(dedupeKey);
      const alert: z.infer<typeof alertSchema> = {
        id: `release:${ev.id}:${ev.eventDate}`,
        kind: "release",
        titleKo: ev.titleKo,
        detailKo: `${whenKo}${ev.eventTimeEt ? ` · ${ev.eventTimeEt} ET` : ""}${earningsGradeLabel ? ` · ${earningsGradeLabel}` : ""}${ev.confirmed ? "" : " · 일정 미확정"}`,
        atIso,
        seen: false,
        symbol: earningsTicker,
        newsId: null,
        gradeLabelKo: earningsGradeLabel,
        thresholdPct: null,
      };
      if (ev.kind === "earnings") earningsAlerts.push(alert);
      else alerts.push(alert);
    }
    if (earningsAlerts.length > 6) {
      const tickers = earningsAlerts
        .map((a) => a.symbol)
        .filter((s): s is string => s !== null);
      alerts.push({
        id: `release:earnings-summary:${market.etDate}:${tickers.join(",")}`,
        kind: "release",
        titleKo: `핵심급·관심 종목 실적 발표 ${earningsAlerts.length}건 임박`,
        detailKo: `${tickers.slice(0, 10).join(", ")}${tickers.length > 10 ? ` 외 ${tickers.length - 10}종목` : ""} · 예고 범위 ${settings.releaseLeadHours}시간 이내 · 개별 일정은 일정 화면에서 확인`,
        atIso: earningsAlerts
          .map((a) => a.atIso)
          .filter((v): v is string => v !== null)
          .sort()[0] ?? null,
        seen: false,
        symbol: null,
        newsId: null,
        gradeLabelKo: "핵심급",
        thresholdPct: null,
      });
    } else {
      alerts.push(...earningsAlerts);
    }

    // Per-grade breadth from the latest stored daily bars. Cap weight
    // is core-only; median needs a sample of at least 5.
    // Job SLA breaches: last successful run older than the per-job
    // freshness budget (job-sla.ts). Reporting only — collection
    // cadence and gates are unchanged; auto-paused jobs recover via
    // the half-open probe in gateJob.
    {
      const [jobStates, successRows, weeklyRows] = await Promise.all([
        db.select().from(schema.operationJobState),
        // Per-job latest success, not a recent-500 window: weekly
        // falls out of any fixed window and then looks like it
        // never succeeded (canonical definition in job-sla.ts).
        db.all<{ job_key: string; finished_at: number | null }>(sql`
          SELECT job_key, max(finished_at) AS finished_at
          FROM operation_runs WHERE status = 'succeeded'
          GROUP BY job_key`),
        db.select({ generatedAt: schema.weeklyReports.generatedAt })
          .from(schema.weeklyReports)
          .orderBy(desc(schema.weeklyReports.generatedAt)).limit(1),
      ]);
      const lastSuccess = new Map<string, Date>();
      for (const row of successRows) {
        if (row.finished_at) {
          lastSuccess.set(row.job_key, new Date(Number(row.finished_at)));
        }
      }
      for (const jobKey of Object.keys(JOB_SLA)) {
        const state = jobStates.find((j) => j.jobKey === jobKey);
        const evaluation = evaluateSla({
          jobKey,
          lastSuccessAt: canonicalLastSuccess(
            lastSuccess.get(jobKey), state?.lastSuccessAt,
            jobKey === "weekly" ? weeklyRows[0]?.generatedAt : null,
          ),
          enabled: state?.enabled ?? true,
          autoPaused: state?.autoPaused ?? false,
          consecutiveFailures: state?.consecutiveFailures ?? 0,
          pausedUntil: state?.pausedUntil ?? null,
          now,
          marketOpen: market.open,
        });
        if (!evaluation || !evaluation.breached) continue;
        // The dedicated stale-quote alert already covers quotes.
        if (jobKey === "quotes" && market.open) continue;
        alerts.push({
          id: `sla:${jobKey}:${evaluation.lastSuccessAt ?? "none"}`,
          kind: "sla",
          titleKo: `${evaluation.labelKo} SLA 초과`,
          detailKo: `${evaluation.detailKo}. 출처·설정에서 작업 상태를 확인하세요.`,
          atIso: evaluation.lastSuccessAt,
          seen: false,
          symbol: null,
          newsId: null,
          gradeLabelKo: null,
          thresholdPct: null,
        });
      }
    }

    // Stage 5: snapshot age beyond its re-materialization SLA.
    // The screen keeps serving the last good payload with its basis
    // time; this alert is how the operator learns warming is overdue
    // instead of discovering staleness on the screen.
    {
      const snapRows = await db.select().from(schema.analysisSnapshots);
      for (const def of SNAPSHOT_DEFS) {
        const row = snapRows.find((r) => r.cacheKey === def.cacheKey);
        const ageMinutes = row
          ? Math.round((now.getTime() - row.computedAt.getTime()) / 60_000) : null;
        if (ageMinutes !== null && ageMinutes <= def.slaMinutes) continue;
        alerts.push({
          id: `snapshot-sla:${def.cacheKey}:${row?.computedAt.toISOString() ?? "missing"}`,
          kind: "sla",
          titleKo: `${def.labelKo} 스냅샷 ${row ? "나이 SLA 초과" : "미물질화"}`,
          detailKo: row
            ? `기준시점 ${row.computedAt.toISOString()} · 나이 ${ageMinutes}분 > SLA ${def.slaMinutes}분. 화면은 마지막 정상본을 기준시점과 함께 표시 중입니다. 운영 화면에서 워밍 상태를 확인하세요.`
            : `저장된 스냅샷이 없어 화면이 읽기 전용 계산으로 표시 중입니다. 다음 수집·워밍에서 물질화됩니다.`,
          atIso: row?.computedAt.toISOString() ?? null,
          seen: false, symbol: null, newsId: null,
          gradeLabelKo: null, thresholdPct: null,
        });
      }
    }

    const medianOf = (xs: number[]): number | null => {
      if (xs.length < 5) return null;
      const sorted = [...xs].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const hi = sorted[mid] ?? 0;
      const lo = sorted[mid - 1] ?? hi;
      return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
    };
    const gradeBreadthRows = (["core", "extended", "watch", "excluded", "unclassified"] as Grade[])
      .map((grade) => {
        const list = snapshot.rows.filter((r) => r.grade === grade);
        const withRet = list.filter((r) => r.ret1d !== null);
        const capped = withRet.filter((r) => r.marketCap !== null && r.marketCap > 0);
        const capTotal = capped.reduce((a, r) => a + (r.marketCap ?? 0), 0);
        return {
          grade,
          labelKo: list[0]?.gradeLabelKo ?? grade,
          count: list.length,
          advancers: withRet.filter((r) => (r.ret1d ?? 0) > 0).length,
          decliners: withRet.filter((r) => (r.ret1d ?? 0) < 0).length,
          medianRet1d: medianOf(withRet.map((r) => r.ret1d as number)),
          capRet1d: grade === "core" && capTotal > 0
            ? capped.reduce((a, r) => a + (r.ret1d as number) * ((r.marketCap ?? 0) / capTotal), 0)
            : null,
          methodKo: gradePolicy(grade).weightingKo,
        };
      })
      .filter((r) => r.count > 0);

    for (const a of alerts) a.seen = seen.has(a.id);
    const kindRank = { sla: 0, stale: 1, price: 2, release: 3, news: 4 } as const;
    alerts.sort(
      (a, b) =>
        Number(a.seen) - Number(b.seen) ||
        kindRank[a.kind] - kindRank[b.kind] ||
        (b.atIso ?? "").localeCompare(a.atIso ?? ""),
    );
    return {
      generatedAt: now.toISOString(),
      marketOpen: market.open,
      marketLabelKo: market.labelKo,
      quoteAsOf,
      settings,
      alerts: alerts.slice(0, 50),
      unseenCount: alerts.filter((a) => !a.seen).length,
      gradeBreadth: { asOfDate: snapshot.asOfDate, rows: gradeBreadthRows },
    };
  }

  return {
    getAlerts: defineAction({
      description:
        "Derives current alerts from stored data only, applying the market-cap + liquidity classification: price-move thresholds are grade-scaled (core ×1, extended ×1.5, watch ×2 of the user's base; excluded/unclassified only when watchlisted), earnings alerts cover core-grade companies plus the watchlist (collapsed into a summary when more than 6 are imminent), plus important unread news (48h), imminent or just-passed indicator/FOMC releases, stale quote collection during market hours, and per-grade breadth from the latest daily bars (cap weight core-only, median only with sample ≥5). No external calls. Pass the previous response's version as ifVersion to get { unchanged: true, version } instead of the full payload when nothing has changed.",
      request: z.object({ ifVersion: z.string().max(200).optional() }),
      response: alertsResponse,
      async handler(ctx, args): Promise<AlertsResponse> {
        const version = await alertsDataVersion(ctx, `${deps.marketState().open}:${deps.marketState().etDate}`);
        if (args.ifVersion !== undefined && args.ifVersion === version) {
          return { unchanged: true, version };
        }
        return { unchanged: false, version, ...(await buildAlerts(ctx)) };
      },
    }),

    setAlertSettings: defineAction({
      description:
        "Saves alert thresholds (price-move percent, minimum news importance, release lead hours) and returns the recomputed alerts.",
      request: settingsSchema,
      response: alertsResponse,
      async handler(ctx, args): Promise<AlertsResponse> {
        await writeSetting(ctx, SETTINGS_KEY, JSON.stringify(args));
        invalidate(ctx, "alerts");
        const version = await alertsDataVersion(ctx, `${deps.marketState().open}:${deps.marketState().etDate}`);
        return { unchanged: false, version, ...(await buildAlerts(ctx)) };
      },
    }),

    markAlertsSeen: defineAction({
      description:
        "Marks the given alert ids as seen (persisted, bounded) and returns the recomputed alerts with updated unseen count.",
      request: z.object({ ids: z.array(z.string().max(200)).max(100) }),
      response: alertsResponse,
      async handler(ctx, args): Promise<AlertsResponse> {
        const seen = await loadSeen(ctx);
        for (const id of args.ids) seen.add(id);
        // Bounded: keep the most recent 500 ids.
        const kept = [...seen].slice(-500);
        await writeSetting(ctx, SEEN_KEY, JSON.stringify(kept));
        invalidate(ctx, "alerts");
        const version = await alertsDataVersion(ctx, `${deps.marketState().open}:${deps.marketState().etDate}`);
        return { unchanged: false, version, ...(await buildAlerts(ctx)) };
      },
    }),
  };
}
