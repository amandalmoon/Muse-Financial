// P1-2 integrity registry + audit. The FK/CHECK/unique constraints
// that migration 0029 enforces are declared here once; the audit
// action counts orphans / out-of-set values / dictionary duplicates
// against the same registry, so "enforced" in the UI means the
// database constraint exists AND the audit shows zero violations.
//
// Deferred on purpose (documented, not silently skipped):
// - filings.ticker -> companies.ticker: companies holds only the
//   tracked subset while filings covers the full universe, so most
//   filings would be orphans by design. A security master is P2-2.
// - company_financials concept/unit/filing dictionary ids: FK
//   enforcement needs a rebuild of the 13.5M-row fact table; the
//   dictionary unique indexes land now, the FK rebuild is staged
//   separately. Writers already resolve ids through the dictionaries.
// - price_history.source CHECK: multi-million-row rebuild deferred;
//   writes are code-constrained to nasdaq|yahoo|finance.
// - Polymorphic refs (empirical_reviews.cell_ref,
//   research_versions.entity_id) and soft refs
//   (operation_runs.job_key, calendar related_series) cannot be FKs.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";

interface FkCheck {
  child: string;
  column: string;
  parent: string;
  parentColumn: string;
  onDelete: "CASCADE" | "SET NULL" | "RESTRICT";
}

export const FK_CHECKS: FkCheck[] = [
  { child: "news_sources", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  { child: "news_claims", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  { child: "news_updates", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  { child: "user_state", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  { child: "news_ticker_tags", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  { child: "indicator_observations", column: "series_pk", parent: "indicator_series", parentColumn: "id", onDelete: "RESTRICT" },
  { child: "indicator_vintages", column: "series_pk", parent: "indicator_series", parentColumn: "id", onDelete: "RESTRICT" },
  { child: "research_forecasts", column: "hypothesis_id", parent: "research_hypotheses", parentColumn: "id", onDelete: "SET NULL" },
  { child: "benchmark_runs", column: "problem_id", parent: "benchmark_problems", parentColumn: "id", onDelete: "RESTRICT" },
  { child: "benchmark_runs", column: "experiment_id", parent: "benchmark_experiments", parentColumn: "id", onDelete: "RESTRICT" },
  { child: "benchmark_runs", column: "agent_run_id", parent: "research_agent_runs", parentColumn: "id", onDelete: "SET NULL" },
  { child: "research_improvement_candidates", column: "experiment_id", parent: "benchmark_experiments", parentColumn: "id", onDelete: "SET NULL" },
  { child: "research_agent_runs", column: "parent_run_id", parent: "research_agent_runs", parentColumn: "id", onDelete: "SET NULL" },
  { child: "empirical_cells", column: "experiment_id", parent: "empirical_experiments", parentColumn: "id", onDelete: "RESTRICT" },
  // P2-2b security master (migration 0031).
  { child: "security_tickers", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "security_links", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "universe_members", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "SET NULL" },
  { child: "institutional_holdings", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "SET NULL" },
  // P2-2c grade/universe history (migration 0032).
  { child: "grade_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "universe_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  // P2-2d consensus security link (migration 0033).
  { child: "consensus_snapshots", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "SET NULL" },
  // Stage 3 linkage (migration 0038).
  { child: "congress_ptr_transactions", column: "doc_id", parent: "congress_ptr_filings", parentColumn: "doc_id", onDelete: "CASCADE" },
  { child: "congress_ptr_parse_state", column: "doc_id", parent: "congress_ptr_filings", parentColumn: "doc_id", onDelete: "CASCADE" },
  { child: "news_ticker_tag_reviews", column: "event_id", parent: "news_events", parentColumn: "id", onDelete: "CASCADE" },
  // Stage 4 attribute history (migration 0039).
  { child: "shares_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "market_cap_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "index_membership_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
  { child: "classification_history", column: "security_id", parent: "securities", parentColumn: "security_id", onDelete: "RESTRICT" },
];

interface EnumCheck {
  table: string;
  column: string;
  allowed: string[];
  nullable?: boolean;
}

const VERIFICATION = [
  "PRIMARY_VERIFIED", "INDEPENDENTLY_CORROBORATED", "SINGLE_SOURCE",
  "CONFLICT", "UNVERIFIED",
];
const GRADE = ["core", "extended", "watch", "excluded", "unclassified"];

export const ENUM_CHECKS: EnumCheck[] = [
  { table: "indicator_series", column: "frequency", allowed: ["daily", "weekly", "monthly", "quarterly", "annual"] },
  { table: "indicator_series", column: "seasonal", allowed: ["SA", "NSA", "NA"] },
  { table: "indicator_series", column: "category", allowed: ["banking", "business", "commodity", "credit", "cycle", "fiscal", "fx", "growth", "household-credit", "housing", "income", "index", "investment", "labor", "liquidity", "prices", "productivity", "rates", "risk", "sentiment", "trade"] },
  { table: "policy_events", column: "kind", allowed: ["executive_order", "rule", "proposed_rule", "notice", "presidential", "fed_release", "fed_monetary", "fomc", "fomc_minutes", "bill"] },
  { table: "quotes", column: "group_name", allowed: ["index", "sector", "stock", "macro", "watchlist"] },
  { table: "quotes", column: "source", allowed: ["finnhub", "finance"], nullable: true },
  { table: "news_events", column: "category", allowed: ["markets", "macro", "monetary", "politics", "world", "companies", "risk"] },
  { table: "news_events", column: "verification_level", allowed: VERIFICATION },
  { table: "news_sources", column: "source_type", allowed: ["official", "media", "specialist"] },
  { table: "news_sources", column: "verification_level", allowed: VERIFICATION },
  { table: "news_claims", column: "verification_level", allowed: VERIFICATION },
  { table: "universe_members", column: "security_type", allowed: ["common", "adr", "preferred", "warrant", "unit", "right", "note", "fund"], nullable: true },
  { table: "universe_members", column: "provisional_grade", allowed: GRADE, nullable: true },
  { table: "universe_members", column: "grade", allowed: GRADE, nullable: true },
  { table: "universe_members", column: "market_cap_source", allowed: ["nasdaq", "shares_x_price"], nullable: true },
  { table: "bills", column: "stage", allowed: ["introduced", "committee", "passed_house", "passed_senate", "passed_both", "presented", "signed", "law", "vetoed", "other"] },
  { table: "calendar_events", column: "kind", allowed: ["indicator", "fomc", "fomc_minutes", "auction", "hearing", "earnings", "deadline"] },
  { table: "calendar_events", column: "source", allowed: ["bls", "bea", "fed", "fedreg", "census", "eia", "treasury", "congress", "earnings", "finnhub", "fred"] },
  { table: "operation_runs", column: "status", allowed: ["running", "succeeded", "failed", "blocked"] },
  { table: "operation_runs", column: "trigger", allowed: ["auto", "manual", "release", "close", "weekly", "bootstrap", "ingest", "scheduled"] },
  { table: "backfill_jobs", column: "status", allowed: ["running", "succeeded", "partial", "failed"] },
  { table: "historical_events", column: "category", allowed: ["recession", "crisis", "monetary", "inflation", "legislation", "trade", "geopolitics"] },
  { table: "research_reports", column: "report_type", allowed: ["daily", "macro", "risk", "bundle"] },
  { table: "research_hypotheses", column: "status", allowed: ["testing", "supported", "rejected", "inconclusive"] },
  { table: "research_experience", column: "kind", allowed: ["success_method", "failed_model", "refuted_hypothesis", "data_limit", "calc_error", "correction"] },
  { table: "research_experience", column: "confidence", allowed: ["single_case", "repeated", "counterexample_checked"] },
  { table: "research_questions", column: "status", allowed: ["discovered", "testing", "supported", "rejected", "inconclusive"] },
  { table: "benchmark_problems", column: "set_type", allowed: ["eval", "dev"] },
  { table: "benchmark_problems", column: "difficulty", allowed: ["easy", "medium", "hard"] },
  { table: "benchmark_experiments", column: "status", allowed: ["prepared", "running", "complete", "partial", "invalid"] },
  { table: "benchmark_runs", column: "system", allowed: ["A", "B", "C", "D", "E"] },
  { table: "benchmark_runs", column: "protocol", allowed: ["legacy", "v2", "v3", "v3.0"] },
  { table: "research_improvement_candidates", column: "status", allowed: ["proposed", "dev_testing", "dev_no_improvement", "eval_testing", "supported", "rejected", "inconclusive"] },
  { table: "research_agent_runs", column: "mode", allowed: ["research", "discovery", "benchmark", "reproduction"] },
  { table: "research_agent_runs", column: "status", allowed: ["succeeded", "failed"] },
  { table: "research_versions", column: "entity_type", allowed: ["hypothesis", "question", "experience"] },
  { table: "empirical_experiments", column: "kind", allowed: ["policy", "transfer", "independent_eval"] },
  { table: "empirical_experiments", column: "status", allowed: ["prepared", "partial", "complete"] },
  { table: "empirical_reviews", column: "review_kind", allowed: ["semantic", "failure_reclassification"] },
  { table: "adjusted_prices", column: "source", allowed: ["yahoo-chart", "nasdaq-dividend-calendar"] },
  { table: "corporate_actions", column: "action_type", allowed: ["dividend", "split"] },
  { table: "quarantine_reviews", column: "gate_status", allowed: ["caution", "quarantined"] },
  { table: "quarantine_reviews", column: "source_surface", allowed: ["screener", "practitioner"] },
  { table: "portfolio_transactions", column: "kind", allowed: ["buy", "sell", "dividend", "fee", "deposit", "withdrawal", "interest", "tax"] },
  { table: "news_ticker_tags", column: "source", allowed: ["auto", "manual"] },
  { table: "financials_normalization_state", column: "status", allowed: ["not_started", "running", "complete", "failed"] },
  { table: "financials_normalization_state", column: "phase", allowed: ["copy", "verify", "delta", "finalize", "done"] },
  { table: "vix_term_structure", column: "tenor", allowed: ["VIX9D", "VIX", "VIX3M", "VIX6M", "VIX1Y"] },
  { table: "nyfed_rates", column: "rate_type", allowed: ["SOFR", "TGCR", "BGCR", "EFFR", "OBFR"] },
  { table: "congress_ptr_filings", column: "chamber", allowed: ["house", "senate"] },
  { table: "insider_transactions", column: "acquired_disposed", allowed: ["A", "D"], nullable: true },
  { table: "insider_transactions", column: "direct_indirect", allowed: ["D", "I"], nullable: true },
  // P2-2b security master (migration 0031).
  { table: "securities", column: "status", allowed: ["listed", "delisted", "unknown"] },
  { table: "securities", column: "security_type", allowed: ["common", "adr", "preferred", "warrant", "unit", "right", "note", "fund"], nullable: true },
  { table: "security_links", column: "link_kind", allowed: ["universe_ticker", "financials_cik", "cusip_13f"] },
  { table: "security_links", column: "method", allowed: ["cik_exact", "cusip_exact", "name_match", "ticker_exchange", "manual"] },
  { table: "security_links", column: "confidence", allowed: ["confirmed", "candidate"] },
  // P2-2c grade/universe history (migration 0032).
  { table: "grade_history", column: "grade", allowed: ["core", "extended", "watch", "excluded", "unclassified"] },
  { table: "grade_history", column: "grade_kind", allowed: ["confirmed", "provisional"] },
  { table: "grade_history", column: "market_cap_source", allowed: ["nasdaq", "shares_x_price"], nullable: true },
  { table: "grade_history", column: "dollar_volume_kind", allowed: ["median60", "day"], nullable: true },
  { table: "grade_history", column: "source", allowed: ["baseline", "list_refresh", "recompute", "manual"] },
  { table: "universe_history", column: "event", allowed: ["baseline", "added", "removed", "grade_change", "ticker_change"] },
  // P2-2e CUSIP evidence (migration 0034).
  { table: "cusip_symbol_observations", column: "source", allowed: ["sec-ftd"] },
  // Stage 3 linkage (migration 0038).
  { table: "insider_collection_state", column: "grade", allowed: GRADE, nullable: true },
  { table: "insider_collection_state", column: "status", allowed: ["ok", "no_cik", "failed"] },
  { table: "consensus_collection_state", column: "grade", allowed: GRADE, nullable: true },
  { table: "consensus_collection_state", column: "status", allowed: ["requested", "seen"] },
  { table: "congress_ptr_transactions", column: "owner_code", allowed: ["SP", "JT", "DC"], nullable: true },
  { table: "congress_ptr_transactions", column: "transaction_type", allowed: ["P", "S", "S (partial)", "E", "E (partial)"] },
  { table: "congress_ptr_parse_state", column: "status", allowed: ["parsed", "no_text", "failed"] },
  { table: "news_ticker_tag_reviews", column: "decision", allowed: ["confirmed", "rejected"] },
  // Stage 4 attribute history (migration 0039).
  { table: "shares_history", column: "source", allowed: ["baseline", "list_refresh", "shares_collect", "manual"] },
  { table: "market_cap_history", column: "market_cap_source", allowed: ["nasdaq", "shares_x_price"] },
  { table: "index_membership_history", column: "index_name", allowed: ["sp500"] },
  { table: "index_membership_history", column: "source", allowed: ["baseline", "list_refresh", "manual"] },
  { table: "classification_history", column: "taxonomy", allowed: ["gics", "nasdaq"] },
  { table: "classification_history", column: "source", allowed: ["baseline", "list_refresh", "manual"] },
];

export const RANGE_CHECKS = [
  { table: "news_events", column: "importance", min: 1, max: 5, nullable: false },
  { table: "empirical_cells", column: "score", min: 0, max: 1, nullable: false },
  { table: "news_ticker_tags", column: "confidence", min: 0, max: 1, nullable: true },
  { table: "insider_collection_state", column: "filings_seen", min: 0, max: 100000, nullable: false },
  { table: "insider_collection_state", column: "rows_stored", min: 0, max: 1000000, nullable: false },
  { table: "congress_ptr_parse_state", column: "transactions", min: 0, max: 1000000, nullable: false },
  { table: "congress_ptr_transactions", column: "amount_min", min: 0, max: 1e12, nullable: true },
  { table: "congress_ptr_transactions", column: "amount_max", min: 0, max: 1e12, nullable: true },
  { table: "shares_history", column: "shares_outstanding", min: 0, max: 1e13, nullable: false },
  { table: "market_cap_history", column: "market_cap", min: 0, max: 1e14, nullable: false },
];

export const DICT_UNIQUE_CHECKS = [
  {
    table: "concept_dict",
    keyExpr: "COALESCE(taxonomy,''), concept, COALESCE(concept_label,''), label_ko",
    labelKo: "concept_dict (taxonomy, concept, label, label_ko)",
  },
  {
    table: "filing_dict",
    keyExpr: "accession, COALESCE(form,''), filed, COALESCE(source_url,'')",
    labelKo: "filing_dict (accession, form, filed, source_url)",
  },
  { table: "unit_dict", keyExpr: "unit", labelKo: "unit_dict (unit)" },
];

const REBUILD_TABLES = [
  "news_events", "news_sources", "news_claims", "news_updates", "user_state",
  "news_ticker_tags", "indicator_series", "indicator_observations",
  "indicator_vintages", "coverage_audit", "research_hypotheses",
  "research_forecasts", "benchmark_problems", "benchmark_experiments",
  "benchmark_runs", "research_improvement_candidates", "research_agent_runs",
  "empirical_experiments", "empirical_cells", "policy_events", "quotes",
  "universe_members", "bills", "calendar_events", "operation_runs",
  "backfill_jobs", "historical_events", "research_reports",
  "research_experience", "research_questions", "research_versions",
  "empirical_reviews", "adjusted_prices", "corporate_actions",
  "quarantine_reviews", "portfolio_transactions",
  "financials_normalization_state", "vix_term_structure", "nyfed_rates",
  "congress_ptr_filings", "insider_transactions",
  "securities", "security_tickers", "security_links", "institutional_holdings",
  "grade_history", "universe_history", "consensus_snapshots",
  "cusip_symbol_observations",
  "insider_collection_state", "consensus_collection_state",
  "congress_ptr_transactions", "congress_ptr_parse_state",
  "news_ticker_tag_reviews",
  "shares_history", "market_cap_history", "index_membership_history",
  "classification_history",
];

async function count(ctx: Ctx, query: ReturnType<typeof sql>): Promise<number> {
  const rows = await ctx.db<typeof schema>().all<{ n: number }>(query);
  return Number(rows[0]?.n ?? 0);
}

export function createIntegrityActions() {
  return {
    getIntegrityAudit: defineAction({
      description:
        "Counts integrity violations against the P1-2 registry: FK orphans, enum/range CHECK violations, and dictionary duplicate keys, with the deferred constraints named. Read-only.",
      request: z.object({ includeDdl: z.boolean().default(false) }),
      response: z.object({
        checks: z.array(z.object({
          kind: z.string(),
          name: z.string(),
          violations: z.number(),
          detailKo: z.string(),
        })),
        totalViolations: z.number(),
        tableCounts: z.array(z.object({ table: z.string(), rows: z.number() })),
        enumValues: z.array(z.object({
          table: z.string(), column: z.string(), values: z.array(z.string()),
        })),
        ddl: z.array(z.object({ name: z.string(), sql: z.string() })),
        deferredKo: z.array(z.string()),
        noteKo: z.string(),
      }),
      async handler(ctx, args) {
        const checks: { kind: string; name: string; violations: number; detailKo: string }[] = [];
        for (const fk of FK_CHECKS) {
          const violations = await count(ctx, sql.raw(
            `SELECT COUNT(*) AS n FROM ${fk.child} c
             WHERE c.${fk.column} IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM ${fk.parent} p WHERE p.${fk.parentColumn} = c.${fk.column})`,
          ));
          checks.push({
            kind: "fk",
            name: `${fk.child}.${fk.column} → ${fk.parent}.${fk.parentColumn}`,
            violations,
            detailKo: `고아 행 ${violations}건 (ON DELETE ${fk.onDelete})`,
          });
        }
        const enumValues: { table: string; column: string; values: string[] }[] = [];
        for (const e of ENUM_CHECKS) {
          const allowed = e.allowed.map((v) => `'${v}'`).join(",");
          const violations = await count(ctx, sql.raw(
            `SELECT COUNT(*) AS n FROM ${e.table}
             WHERE ${e.column} NOT IN (${allowed})${e.nullable ? ` AND ${e.column} IS NOT NULL` : ""}`,
          ));
          checks.push({
            kind: "check",
            name: `${e.table}.${e.column}`,
            violations,
            detailKo: `허용 집합 밖 ${violations}건`,
          });
          const distinct = await ctx.db<typeof schema>().all<{ v: string | null }>(sql.raw(
            `SELECT DISTINCT ${e.column} AS v FROM ${e.table} ORDER BY 1 LIMIT 40`,
          ));
          enumValues.push({
            table: e.table, column: e.column,
            values: distinct.map((r) => r.v ?? "(null)"),
          });
        }
        for (const r of RANGE_CHECKS) {
          const violations = await count(ctx, sql.raw(
            `SELECT COUNT(*) AS n FROM ${r.table}
             WHERE (${r.column} < ${r.min} OR ${r.column} > ${r.max})${r.nullable ? ` AND ${r.column} IS NOT NULL` : ""}`,
          ));
          checks.push({
            kind: "check",
            name: `${r.table}.${r.column} ${r.min}..${r.max}`,
            violations,
            detailKo: `범위 밖 ${violations}건`,
          });
        }
        for (const d of DICT_UNIQUE_CHECKS) {
          const violations = await count(ctx, sql.raw(
            `SELECT COALESCE(SUM(c - 1), 0) AS n FROM (
               SELECT COUNT(*) AS c FROM ${d.table} GROUP BY ${d.keyExpr} HAVING c > 1)`,
          ));
          checks.push({
            kind: "unique",
            name: d.labelKo,
            violations,
            detailKo: `중복 키 초과 행 ${violations}건`,
          });
        }
        const tableCounts: { table: string; rows: number }[] = [];
        for (const table of REBUILD_TABLES) {
          tableCounts.push({
            table,
            rows: await count(ctx, sql.raw(`SELECT COUNT(*) AS n FROM ${table}`)),
          });
        }
        const ddl = args.includeDdl
          ? await ctx.db<typeof schema>().all<{ name: string; sql: string }>(sql.raw(
              `SELECT name, sql FROM sqlite_master
               WHERE sql IS NOT NULL AND (tbl_name IN (${REBUILD_TABLES.map((t) => `'${t}'`).join(",")}))
               ORDER BY tbl_name, type DESC, name`,
            ))
          : [];
        return {
          checks,
          totalViolations: checks.reduce((sum, c) => sum + c.violations, 0),
          tableCounts,
          enumValues,
          ddl,
          deferredKo: [
            "filings.ticker → companies: companies는 추적 부분집합, filings는 전체 유니버스라 고아가 설계상 다수 (보안 마스터 P2-2b 구축됨 — filings의 security_id 병행은 시점 조회 단계에서 검토)",
            "company_financials 사전 id FK: 1,355만 행 테이블 재구축이 필요해 단계 분리 (사전 유니크 인덱스는 이번에 적용)",
            "price_history.source CHECK: 수백만 행 재구축 단계 분리 (쓰기는 코드로 nasdaq|yahoo|finance만 허용)",
            "다형 참조(empirical_reviews.cell_ref, research_versions.entity_id)와 소프트 참조(operation_runs.job_key 등)는 FK 불가",
            "coverage_audit.series_pk: 키 공간이 지표 시리즈만이 아님 — price:<종목> 행은 의도된 일봉 커버리지 감사라 고아가 아니며, 분류 불가 행만 운영 검증에서 고아로 셈. FK 부적합, 감사 전용 테이블로 유지",
            "empirical_cells.problem_id: 동결 실험 셀이 benchmark_problems에 없는 문제 34건을 참조 — 동결 기록 보존을 위해 FK 미적용",
          ],
          noteKo:
            "위반 0인 제약만 마이그레이션으로 강제합니다. 위반이 있으면 데이터 정리 없이 제약을 걸지 않고 이 목록에 남깁니다.",
        };
      },
    }),
  };
}
