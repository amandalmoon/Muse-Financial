// Dedicated price-chart data (chart-expression stage 1, 2026-12-25):
// canonical stored daily OHLCV for one symbol, separated from the
// batch getPricePanel so chart detail never bloats multi-symbol
// responses. Warmup bars before the window are flagged inWindow=false
// so 20/50/200-day moving averages are correct at the window edge.
// Prices are unadjusted vendor values (dividend-excluded); the stored
// adjusted close and dividend/split events ride along as separate
// series and are never synthesized where not collected.
import { defineAction, z } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";

export function createPriceChartActions() {
  return {
    getPriceChart: defineAction({
      description:
        "Dedicated price-chart data for one symbol: canonical stored daily OHLCV bars (Nasdaq official first, Yahoo/finance gap-fill only where no official bar exists) for the requested lookback plus up to 260 earlier warmup bars flagged inWindow=false so 20/50/200-day moving averages are correct at the window edge, with per-bar source, stored Yahoo adjusted close where collected, dividend/split events in the window, visible-range source counts and sample range. Prices are unadjusted vendor values (dividend-excluded); adjusted close is a separate stored series, never synthesized.",
      request: z.object({
        symbol: z.string().trim().min(1).max(12),
        days: z.number().int().min(7).max(36500).nullable().default(null),
      }),
      response: z.object({
        symbol: z.string(),
        sampleFrom: z.string().nullable(),
        sampleTo: z.string().nullable(),
        sampleCount: z.number(),
        storedFrom: z.string().nullable(),
        latestClose: z.number().nullable(),
        latestSource: z.string().nullable(),
        sources: z.array(z.object({ source: z.string(), rows: z.number() })),
        adjustedCount: z.number(),
        adjustedFrom: z.string().nullable(),
        adjustedTo: z.string().nullable(),
        bars: z.array(z.object({
          date: z.string(),
          open: z.number().nullable(),
          high: z.number().nullable(),
          low: z.number().nullable(),
          close: z.number(),
          volume: z.number().nullable(),
          source: z.string(),
          adjClose: z.number().nullable(),
          inWindow: z.boolean(),
        })),
        events: z.array(z.object({
          eventDate: z.string(),
          actionType: z.string(),
          amount: z.number().nullable(),
          ratio: z.number().nullable(),
          source: z.string(),
        })),
        limitation: z.string().nullable(),
        note: z.string(),
      }),
      async handler(ctx, args) {
        const db = ctx.db<typeof schema>();
        const symbol = args.symbol.trim().toUpperCase();
        const barCols = {
          date: schema.priceHistoryCanonical.date,
          open: schema.priceHistoryCanonical.open,
          high: schema.priceHistoryCanonical.high,
          low: schema.priceHistoryCanonical.low,
          close: schema.priceHistoryCanonical.close,
          volume: schema.priceHistoryCanonical.volume,
          source: schema.priceHistoryCanonical.source,
        };
        const agg = await db
          .select({
            first: sql<string | null>`min(${schema.priceHistoryCanonical.date})`,
            last: sql<string | null>`max(${schema.priceHistoryCanonical.date})`,
          })
          .from(schema.priceHistoryCanonical)
          .where(eq(schema.priceHistoryCanonical.symbol, symbol));
        const storedFrom = agg[0]?.first ?? null;
        const latestDate = agg[0]?.last ?? null;

        interface BarRow {
          date: string; open: number | null; high: number | null;
          low: number | null; close: number; volume: number | null; source: string;
        }
        let cutoffKey: string | null = null;
        let warmup: BarRow[] = [];
        let visible: BarRow[] = [];
        if (latestDate) {
          if (args.days === null) {
            visible = await db.select(barCols).from(schema.priceHistoryCanonical)
              .where(eq(schema.priceHistoryCanonical.symbol, symbol))
              .orderBy(schema.priceHistoryCanonical.date);
          } else {
            const cutoff = new Date(`${latestDate}T00:00:00Z`);
            cutoff.setUTCDate(cutoff.getUTCDate() - args.days);
            cutoffKey = cutoff.toISOString().slice(0, 10);
            const [visibleRows, warmupRows] = await Promise.all([
              db.select(barCols).from(schema.priceHistoryCanonical)
                .where(sql`${schema.priceHistoryCanonical.symbol} = ${symbol} AND ${schema.priceHistoryCanonical.date} > ${cutoffKey}`)
                .orderBy(schema.priceHistoryCanonical.date),
              // 260 prior bars: enough for a 200-day average on the
              // first visible bar, without shipping the full history
              // for a short window.
              db.select(barCols).from(schema.priceHistoryCanonical)
                .where(sql`${schema.priceHistoryCanonical.symbol} = ${symbol} AND ${schema.priceHistoryCanonical.date} <= ${cutoffKey}`)
                .orderBy(desc(schema.priceHistoryCanonical.date))
                .limit(260),
            ]);
            visible = visibleRows;
            warmup = [...warmupRows].reverse();
          }
        }

        const visibleFrom = visible[0]?.date ?? null;
        const [adjustedRows, eventRows] = visibleFrom
          ? await Promise.all([
              db.select({
                date: schema.adjustedPrices.date,
                adjClose: schema.adjustedPrices.adjClose,
                source: schema.adjustedPrices.source,
              }).from(schema.adjustedPrices)
                .where(sql`${schema.adjustedPrices.symbol} = ${symbol} AND ${schema.adjustedPrices.date} >= ${visibleFrom}`)
                .orderBy(schema.adjustedPrices.date),
              db.select({
                eventDate: schema.corporateActions.eventDate,
                actionType: schema.corporateActions.actionType,
                amount: schema.corporateActions.amount,
                ratio: schema.corporateActions.ratio,
                source: schema.corporateActions.source,
              }).from(schema.corporateActions)
                .where(sql`${schema.corporateActions.symbol} = ${symbol} AND ${schema.corporateActions.eventDate} >= ${visibleFrom}`)
                .orderBy(schema.corporateActions.eventDate)
                .limit(500),
            ])
          : [[], []];
        // One adjusted value per date: the Yahoo chart series wins
        // over any other stored source for the same day.
        const adjByDate = new Map<string, number>();
        for (const row of adjustedRows) {
          if (!adjByDate.has(row.date) || row.source === "yahoo-chart") {
            adjByDate.set(row.date, row.adjClose);
          }
        }
        const adjustedDates = [...adjByDate.keys()].sort();
        const sourceCounts = new Map<string, number>();
        for (const bar of visible) {
          sourceCounts.set(bar.source, (sourceCounts.get(bar.source) ?? 0) + 1);
        }
        const last = visible[visible.length - 1] ?? null;
        return {
          symbol,
          sampleFrom: visibleFrom,
          sampleTo: last?.date ?? null,
          sampleCount: visible.length,
          storedFrom,
          latestClose: last?.close ?? null,
          latestSource: last?.source ?? null,
          sources: [...sourceCounts.entries()].map(([source, rows]) => ({ source, rows })),
          adjustedCount: adjustedDates.length,
          adjustedFrom: adjustedDates[0] ?? null,
          adjustedTo: adjustedDates[adjustedDates.length - 1] ?? null,
          bars: [
            ...warmup.map((b) => ({ ...b, adjClose: null, inWindow: false })),
            ...visible.map((b) => ({
              ...b,
              adjClose: adjByDate.get(b.date) ?? null,
              inWindow: true,
            })),
          ],
          events: eventRows,
          limitation:
            storedFrom === null || latestDate === null
              ? "저장된 일봉이 없습니다. Nasdaq 소급 수집 후 표시됩니다."
              : cutoffKey !== null && storedFrom > cutoffKey
                ? `요청 기간보다 저장 범위가 짧습니다 (저장 ${storedFrom}~${latestDate}, Nasdaq 무료 범위 최근 약 10년).`
                : null,
          note: "캔들·거래량은 비조정 공표 OHLCV(배당 제외)이며 Nasdaq 공식 일봉이 우선하고 공식 봉이 없는 날짜만 Yahoo·finance 보완값을 씁니다. 조정종가는 수집된 종목·기간에만 별도 선으로 표시하고 없는 구간은 합성하지 않습니다.",
        };
      },
    }),
  };
}
