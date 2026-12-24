// Company financials storage layer + normalization migration.
//
// Design: ~/workspace/goals/financial-monitor/files/
// 2026-12-21-normalization-migration-design.md (v2).
//
// company_financials held ~13.5M SEC XBRL facts with the same concept,
// label, accession, form, filed date, source URL and unit text repeated
// on every row (~216 bytes/row measured 2026-12-21, ~2.9GB total). The
// normalized shape keeps dictionary ids on the fact row:
//   concept_dict(id, taxonomy, concept, concept_label, label_ko)
//     identity (taxonomy, concept, concept_label); label_ko is in the
//     unique index only so a conflicting Korean label splits into its
//     own row instead of being overwritten.
//   filing_dict(id, accession, form, filed, source_url)
//     ticker deliberately stays on the fact table: one accession can be
//     attached to several tickers and source_url embeds the CIK, so the
//     identity is the full tuple, not accession alone.
//   unit_dict(id, unit)
//   company_financials(id, ticker, concept_id, unit_id, period_end,
//     period_start, period_start_key, fiscal_year, fiscal_period,
//     filing_id, value, frame, fetched_at)
// period_start_key stays: it is COALESCE(period_start, ''), the non-null
// form the dedupe unique index needs because SQLite treats NULLs as
// distinct (confirmed in schema.ts / migration 0010).
//
// The runtime chunk migration completed 2026-12-21 (13,554,154 rows,
// 5,416 tickers, ESS/UDR/MCD/NEE/AAPL samples equal; old table dropped
// and VACUUM done, logical DB ~2.60GB). Its one-off actions and engine
// were removed in the 2026-12-21 necessity cleanup; the verification
// evidence stays in the financials_normalization_state row and in
// NECESSITY-INVENTORY.md. What remains here is the storage layer:
// reads/writes switch on the state row (normalized joins after the
// swap), and the collection pause guard stays as a safety net.

import type { Ctx } from "@hatch/space-sdk";
import { sql, type SQL } from "drizzle-orm";
import * as schema from "./schema";

// Full old-shape fact row. Every consumer (normalization engine, PRAC,
// screener, shares-outstanding) reads this shape regardless of which
// physical schema is live.
export interface FactRow {
  id: number;
  ticker: string;
  concept: string;
  taxonomy: string | null;
  conceptLabel: string | null;
  labelKo: string;
  unit: string;
  periodEnd: string;
  periodStart: string | null;
  periodStartKey: string;
  fiscalYear: number | null;
  fiscalPeriod: string | null;
  form: string | null;
  filed: string;
  value: number;
  accession: string;
  frame: string | null;
  sourceUrl: string | null;
  fetchedAt: Date;
}
export type FactInsert = Omit<FactRow, "id">;

export const NORMALIZATION_PAUSE_MESSAGE =
  "company_financials 정규화 마이그레이션 진행 중이라 SEC·전체종목 수집을 일시정지했습니다. 완료 후 자동 재개됩니다.";

type NormStatus = "not_started" | "running" | "complete" | "failed";

interface NormState {
  status: NormStatus;
  phase: string;
  cursorTicker: string | null;
  tickersTotal: number;
  tickersDone: number;
  rowsCopied: number;
  chunkFailures: number;
  leaseUntil: number | null;
  detail: Record<string, unknown>;
  error: string | null;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
}

interface StateRow {
  status: string;
  phase: string;
  cursor_ticker: string | null;
  tickers_total: number;
  tickers_done: number;
  rows_copied: number;
  chunk_failures: number;
  lease_until: number | null;
  detail_json: string | null;
  error: string | null;
  started_at: number | null;
  updated_at: number;
  finished_at: number | null;
}

function parseDetail(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function readState(ctx: Ctx): Promise<NormState | null> {
  try {
    const rows = await ctx.db<typeof schema>().all<StateRow>(
      sql`SELECT status, phase, cursor_ticker, tickers_total, tickers_done,
            rows_copied, chunk_failures, lease_until, detail_json, error,
            started_at, updated_at, finished_at
          FROM financials_normalization_state WHERE id = 1`,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      status: (["not_started", "running", "complete", "failed"].includes(row.status)
        ? row.status
        : "not_started") as NormStatus,
      phase: row.phase,
      cursorTicker: row.cursor_ticker,
      tickersTotal: Number(row.tickers_total),
      tickersDone: Number(row.tickers_done),
      rowsCopied: Number(row.rows_copied),
      chunkFailures: Number(row.chunk_failures),
      leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
      detail: parseDetail(row.detail_json),
      error: row.error,
      startedAt: row.started_at === null ? null : Number(row.started_at),
      updatedAt: Number(row.updated_at),
      finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    };
  } catch {
    // State table absent (migration 0023 not applied yet): old schema.
    return null;
  }
}

/** True while the migration window is open; collection guards check this. */
export async function isNormalizationActive(ctx: Ctx): Promise<boolean> {
  const state = await readState(ctx);
  return state?.status === "running";
}

/** True after the swap; reads/writes use the normalized joins. */
export async function isNormalized(ctx: Ctx): Promise<boolean> {
  const state = await readState(ctx);
  return state?.status === "complete";
}

// --- dual-mode reads ---

export interface LoadFactsOptions {
  tickers: string[];
  concepts?: string[];
  unit?: string;
  filedLte?: string;
  periodEndGte?: string;
  valueGtZero?: boolean;
}

interface FactSqlRow extends Omit<FactRow, "fetchedAt"> {
  fetchedAtMs: number;
}

export async function loadFacts(ctx: Ctx, opts: LoadFactsOptions): Promise<FactRow[]> {
  if (opts.tickers.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const inList = (values: string[]) =>
    sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
  const normalized = await isNormalized(ctx);
  let rows: FactSqlRow[];
  if (normalized) {
    const conditions: SQL[] = [sql`v.ticker IN ${inList(opts.tickers)}`];
    if (opts.concepts && opts.concepts.length > 0) {
      conditions.push(sql`c.concept IN ${inList(opts.concepts)}`);
    }
    if (opts.unit) conditions.push(sql`u.unit = ${opts.unit}`);
    if (opts.filedLte) conditions.push(sql`f.filed <= ${opts.filedLte}`);
    if (opts.periodEndGte) conditions.push(sql`v.period_end >= ${opts.periodEndGte}`);
    if (opts.valueGtZero) conditions.push(sql`v.value > 0`);
    rows = await db.all<FactSqlRow>(sql`
      SELECT v.id AS id, v.ticker AS ticker, c.concept AS concept,
        c.taxonomy AS taxonomy, c.concept_label AS conceptLabel,
        c.label_ko AS labelKo, u.unit AS unit, v.period_end AS periodEnd,
        v.period_start AS periodStart, v.period_start_key AS periodStartKey,
        v.fiscal_year AS fiscalYear, v.fiscal_period AS fiscalPeriod,
        f.form AS form, f.filed AS filed, v.value AS value,
        f.accession AS accession, v.frame AS frame,
        f.source_url AS sourceUrl, v.fetched_at AS fetchedAtMs
      FROM company_financials v
      JOIN concept_dict c ON c.id = v.concept_id
      JOIN unit_dict u ON u.id = v.unit_id
      JOIN filing_dict f ON f.id = v.filing_id
      WHERE ${sql.join(conditions, sql` AND `)}`);
  } else {
    const conditions: SQL[] = [sql`ticker IN ${inList(opts.tickers)}`];
    if (opts.concepts && opts.concepts.length > 0) {
      conditions.push(sql`concept IN ${inList(opts.concepts)}`);
    }
    if (opts.unit) conditions.push(sql`unit = ${opts.unit}`);
    if (opts.filedLte) conditions.push(sql`filed <= ${opts.filedLte}`);
    if (opts.periodEndGte) conditions.push(sql`period_end >= ${opts.periodEndGte}`);
    if (opts.valueGtZero) conditions.push(sql`value > 0`);
    rows = await db.all<FactSqlRow>(sql`
      SELECT id, ticker, concept, taxonomy, concept_label AS conceptLabel,
        label_ko AS labelKo, unit, period_end AS periodEnd,
        period_start AS periodStart, period_start_key AS periodStartKey,
        fiscal_year AS fiscalYear, fiscal_period AS fiscalPeriod,
        form, filed, value, accession, frame, source_url AS sourceUrl,
        fetched_at AS fetchedAtMs
      FROM company_financials
      WHERE ${sql.join(conditions, sql` AND `)}`);
  }
  return rows.map((row) => ({
    ...row,
    fetchedAt: new Date(Number(row.fetchedAtMs)),
  }));
}

export async function countAndLatestFiled(
  ctx: Ctx,
  ticker: string,
): Promise<{ count: number; latestFiled: string | null }> {
  const db = ctx.db<typeof schema>();
  const normalized = await isNormalized(ctx);
  const rows = normalized
    ? await db.all<{ n: number; latest: string | null }>(sql`
        SELECT count(*) AS n, max(f.filed) AS latest
        FROM company_financials v
        JOIN filing_dict f ON f.id = v.filing_id
        WHERE v.ticker = ${ticker}`)
    : await db.all<{ n: number; latest: string | null }>(sql`
        SELECT count(*) AS n, max(filed) AS latest
        FROM company_financials WHERE ticker = ${ticker}`);
  return {
    count: Number(rows[0]?.n ?? 0),
    latestFiled: rows[0]?.latest ?? null,
  };
}

// --- dual-mode writes ---

// Dictionary id caches: ids are stable once created (dict rows are never
// deleted), so a process-level cache is safe and only an optimization.
const conceptIdCache = new Map<string, number>();
const filingIdCache = new Map<string, number>();
const unitIdCache = new Map<string, number>();

async function resolveConceptId(ctx: Ctx, row: FactInsert): Promise<number> {
  const key = [row.taxonomy ?? "", row.concept, row.conceptLabel ?? "", row.labelKo].join("");
  const cached = conceptIdCache.get(key);
  if (cached !== undefined) return cached;
  const db = ctx.db<typeof schema>();
  await db.run(sql`
    INSERT OR IGNORE INTO concept_dict (taxonomy, concept, concept_label, label_ko)
    VALUES (${row.taxonomy}, ${row.concept}, ${row.conceptLabel}, ${row.labelKo})`);
  const found = await db.all<{ id: number }>(sql`
    SELECT id FROM concept_dict
    WHERE COALESCE(taxonomy, '') = ${row.taxonomy ?? ""}
      AND concept = ${row.concept}
      AND COALESCE(concept_label, '') = ${row.conceptLabel ?? ""}
      AND label_ko = ${row.labelKo}`);
  const id = Number(found[0]?.id);
  if (!Number.isFinite(id)) throw new Error(`concept_dict 해석 실패: ${row.concept}`);
  conceptIdCache.set(key, id);
  return id;
}

async function resolveFilingId(ctx: Ctx, row: FactInsert): Promise<number> {
  const key = [row.accession, row.form ?? "", row.filed, row.sourceUrl ?? ""].join("");
  const cached = filingIdCache.get(key);
  if (cached !== undefined) return cached;
  const db = ctx.db<typeof schema>();
  await db.run(sql`
    INSERT OR IGNORE INTO filing_dict (accession, form, filed, source_url)
    VALUES (${row.accession}, ${row.form}, ${row.filed}, ${row.sourceUrl})`);
  const found = await db.all<{ id: number }>(sql`
    SELECT id FROM filing_dict
    WHERE accession = ${row.accession}
      AND COALESCE(form, '') = ${row.form ?? ""}
      AND filed = ${row.filed}
      AND COALESCE(source_url, '') = ${row.sourceUrl ?? ""}`);
  const id = Number(found[0]?.id);
  if (!Number.isFinite(id)) throw new Error(`filing_dict 해석 실패: ${row.accession}`);
  filingIdCache.set(key, id);
  return id;
}

async function resolveUnitId(ctx: Ctx, unit: string): Promise<number> {
  const cached = unitIdCache.get(unit);
  if (cached !== undefined) return cached;
  const db = ctx.db<typeof schema>();
  await db.run(sql`INSERT OR IGNORE INTO unit_dict (unit) VALUES (${unit})`);
  const found = await db.all<{ id: number }>(
    sql`SELECT id FROM unit_dict WHERE unit = ${unit}`,
  );
  const id = Number(found[0]?.id);
  if (!Number.isFinite(id)) throw new Error(`unit_dict 해석 실패: ${unit}`);
  unitIdCache.set(unit, id);
  return id;
}

/**
 * Upserts collected facts into whichever physical schema is live.
 * Pre-swap this is exactly the old conflict behavior. Post-swap the
 * identity is (ticker, concept_id, unit_id, period_start_key,
 * period_end, filing_id): taxonomy/label/source_url are part of the
 * dictionary identity, so a changed label or URL creates a new fact row
 * and retains the old one instead of overwriting it in place.
 */
export async function insertFacts(ctx: Ctx, rows: FactInsert[]): Promise<void> {
  if (rows.length === 0) return;
  const db = ctx.db<typeof schema>();
  if (await isNormalized(ctx)) {
    const resolved: { row: FactInsert; conceptId: number; unitId: number; filingId: number }[] = [];
    for (const row of rows) {
      resolved.push({
        row,
        conceptId: await resolveConceptId(ctx, row),
        unitId: await resolveUnitId(ctx, row.unit),
        filingId: await resolveFilingId(ctx, row),
      });
    }
    for (let i = 0; i < resolved.length; i += 200) {
      const chunk = resolved.slice(i, i + 200);
      await db.run(sql`
        INSERT INTO company_financials
          (ticker, concept_id, unit_id, period_end, period_start,
           period_start_key, fiscal_year, fiscal_period, filing_id, value,
           frame, fetched_at)
        VALUES ${sql.join(
          chunk.map(
            ({ row, conceptId, unitId, filingId }) => sql`(
              ${row.ticker}, ${conceptId}, ${unitId}, ${row.periodEnd},
              ${row.periodStart}, ${row.periodStartKey}, ${row.fiscalYear},
              ${row.fiscalPeriod}, ${filingId}, ${row.value}, ${row.frame},
              ${row.fetchedAt.getTime()})`,
          ),
          sql`, `,
        )}
        ON CONFLICT (ticker, concept_id, unit_id, period_start_key, period_end, filing_id)
        DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at`);
    }
    return;
  }
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    await db.run(sql`
      INSERT INTO company_financials
        (ticker, concept, taxonomy, concept_label, label_ko, unit,
         period_end, period_start, period_start_key, fiscal_year,
         fiscal_period, form, filed, value, accession, frame, source_url,
         fetched_at)
      VALUES ${sql.join(
        chunk.map(
          (row) => sql`(
            ${row.ticker}, ${row.concept}, ${row.taxonomy}, ${row.conceptLabel},
            ${row.labelKo}, ${row.unit}, ${row.periodEnd}, ${row.periodStart},
            ${row.periodStartKey}, ${row.fiscalYear}, ${row.fiscalPeriod},
            ${row.form}, ${row.filed}, ${row.value}, ${row.accession},
            ${row.frame}, ${row.sourceUrl}, ${row.fetchedAt.getTime()})`,
        ),
        sql`, `,
      )}
      ON CONFLICT (ticker, concept, unit, period_start_key, period_end, filed, accession)
      DO UPDATE SET value = excluded.value, taxonomy = excluded.taxonomy,
        concept_label = excluded.concept_label,
        source_url = excluded.source_url, fetched_at = excluded.fetched_at`);
  }
}

