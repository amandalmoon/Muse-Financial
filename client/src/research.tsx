// Research workspace: data inspection, quantitative methods, domain
// analysis, regimes/interactions, three test reports and self-audit.
// All figures come from the stored report bundle generated server-side from
// stored observations; this file only renders them.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtKstFull, fmtNumber, fmtSigned } from "./lib";
import { Chip, EmptyState, MultiSeriesChart, SectionTitle } from "./components";
import type { ResearchReport, ResearchWorkspace } from "../../server/src/research";

type Section = "reports" | "inspection" | "methods" | "domains" | "regimes" | "audit";
export type ResearchReportId = "daily" | "macro" | "risk";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "reports", label: "시험 보고서" },
  { id: "inspection", label: "데이터 검사" },
  { id: "methods", label: "정량 도구" },
  { id: "domains", label: "경제 상태" },
  { id: "regimes", label: "국면·상호작용" },
  { id: "audit", label: "감사·미해결 질문" },
];

export function ResearchView({
  setNotice,
  reportId,
  onReportIdChange,
}: {
  setNotice: (message: string) => void;
  reportId: ResearchReportId;
  onReportIdChange: (reportId: ResearchReportId) => void;
}) {
  const queryClient = useQueryClient();
  const [section, setSection] = useState<Section>("reports");
  const query = useQuery({
    queryKey: ["researchWorkspace"],
    queryFn: () => api.getResearchWorkspace({}),
  });
  const generate = useMutation({
    mutationFn: () => api.generateResearchReports({}),
    onSuccess: (result) => {
      queryClient.setQueryData(["researchWorkspace"], result);
      setNotice("저장된 데이터로 연구 보고서를 다시 계산하고 자체 감사를 완료했습니다.");
    },
    onError: () => setNotice("연구 보고서 재생성에 실패했습니다. 기존 저장 보고서는 그대로입니다."),
  });
  const workspace = query.data?.workspace;

  if (query.isPending) {
    return <p className="py-12 text-sm text-[var(--dim)]">연구 보고서를 불러오는 중입니다…</p>;
  }
  if (query.isError || !workspace) {
    return (
      <div className="mt-4">
        <EmptyState>
          <p>연구 보고서를 불러오지 못했습니다.</p>
          <button
            type="button"
            onClick={() => generate.mutate()}
            disabled={generate.isPending}
            className="mt-3 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50"
          >
            {generate.isPending ? "계산 중…" : "저장 데이터로 보고서 생성"}
          </button>
        </EmptyState>
      </div>
    );
  }

  const report = workspace.reports.find((r) => r.id === reportId) ?? workspace.reports[0];

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b-2 border-[var(--text)] pb-3">
        <div className="min-w-0">
          <p className="eyebrow">Analytical Intelligence &amp; Research Validation</p>
          <h2 className="headline mt-1 text-2xl font-black leading-tight">연구 보고서와 분석 검증</h2>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            기준일 <span className="nowrap font-mono">{workspace.asOf}</span> · 생성{" "}
            <span className="nowrap">{fmtKstFull(workspace.generatedAt)} 한국 시간</span> · 감사 통과{" "}
            {workspace.audit.passCount} · 경고 {workspace.audit.warnCount} · 실패 {workspace.audit.failCount}
          </p>
        </div>
        <button
          type="button"
          onClick={() => generate.mutate()}
          disabled={generate.isPending}
          className="shrink-0 bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50"
        >
          {generate.isPending ? "재계산 중…" : "현재 데이터로 재생성"}
        </button>
      </div>

      {workspace.stale && (
        <p className="mt-3 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-sm leading-relaxed" role="status">
          보고서 생성 이후 저장 데이터가 바뀌었습니다. 아래 수치는 생성 시점 스냅샷이며, 최신 데이터로 보려면 재생성하세요.
        </p>
      )}

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-label="연구 데이터 규모">
        <TotalCell label="카탈로그 시리즈" value={`${fmtNumber(workspace.totals.catalogSeries, 0)}개`} sub={`FRED ${workspace.totals.fredSeries}개`} />
        <TotalCell label="지표 관측" value={fmtNumber(workspace.totals.indicatorObservations, 0)} sub="저장 행" />
        <TotalCell label="가격 이력" value={`${workspace.totals.priceSymbols}종목`} sub={`${fmtNumber(workspace.totals.priceRows, 0)}행 · 약 10년`} />
        <TotalCell label="XBRL 사실" value={fmtNumber(workspace.totals.financialFacts, 0)} sub="SEC Company Facts" />
        <TotalCell label="빈티지" value={fmtNumber(workspace.totals.vintageRows, 0)} sub={`${workspace.totals.vintageSeries}개 시리즈`} />
        <TotalCell label="검증 뉴스" value={`${fmtNumber(workspace.totals.newsEvents, 0)}건`} sub={`역사 사건 ${workspace.totals.historicalEvents}건`} />
      </div>

      <nav aria-label="연구 화면 메뉴" className="scrollbar-none mt-4 flex gap-x-1 overflow-x-auto border-y border-[var(--border)]">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setSection(item.id)}
            aria-current={section === item.id ? "page" : undefined}
            className={
              section === item.id
                ? "-mb-px shrink-0 border-b-[3px] border-[var(--bronze)] px-3 py-2 text-sm font-bold"
                : "shrink-0 px-3 py-2 text-sm font-medium text-[var(--dim)] hover:text-[var(--text)]"
            }
          >
            {item.label}
          </button>
        ))}
      </nav>

      {section === "reports" && report && (
        <>
          <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label="보고서 선택">
            {workspace.reports.map((item) => (
              <Chip
                key={item.id}
                label={`${item.code} · ${item.title}`}
                active={report.id === item.id}
                onClick={() => onReportIdChange(item.id)}
              />
            ))}
          </div>
          <ReportView report={report} />
        </>
      )}
      {section === "inspection" && <InspectionView workspace={workspace} />}
      {section === "methods" && <MethodsView workspace={workspace} />}
      {section === "domains" && <DomainsView workspace={workspace} />}
      {section === "regimes" && <RegimesView workspace={workspace} />}
      {section === "audit" && <AuditView workspace={workspace} />}
    </div>
  );
}

function TotalCell({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
      <div className="text-[11px] font-bold text-[var(--dim)]">{label}</div>
      <div className="tnum mt-0.5 text-[15px] font-bold">{value}</div>
      <div className="text-[11px] text-[var(--dim)]">{sub}</div>
    </div>
  );
}

function ReportView({ report }: { report: ResearchReport }) {
  return (
    <article className="mt-4" aria-label={`${report.code} ${report.title}`}>
      <p className="eyebrow">{report.code} · 기준일 {report.asOf}</p>
      <h3 className="headline mt-1 text-[26px] font-black leading-tight sm:text-[32px]">{report.title}</h3>
      <p className="mt-1 text-sm text-[var(--dim)]">{report.subtitle}</p>

      <section aria-label="핵심 연구 질문" className="mt-4 border-y border-[var(--border-strong)] py-3">
        <h4 className="text-[13px] font-bold text-[var(--accent)]">핵심 연구 질문</h4>
        <p className="headline mt-1 text-lg font-bold leading-relaxed">{report.question}</p>
      </section>

      <section aria-label="주요 발견 요약" className="mt-4">
        <SectionTitle>주요 발견</SectionTitle>
        <ol className="space-y-2">
          {report.executiveSummary.map((item, index) => (
            <li key={index} className="flex gap-3 text-[15px] leading-relaxed">
              <span className="headline shrink-0 font-black text-[var(--accent)]">{index + 1}</span>
              <span>{item}</span>
            </li>
          ))}
        </ol>
      </section>

      <section aria-label="상세 분석" className="mt-2">
        <SectionTitle>데이터와 해석</SectionTitle>
        <div className="space-y-6">
          {report.findings.map((finding) => (
            <div key={finding.heading} className="border-t border-[var(--border)] pt-3">
              <h4 className="headline text-lg font-bold leading-snug">{finding.heading}</h4>
              <p className="mt-1.5 text-[15px] leading-[1.75]">{finding.body}</p>
              {finding.evidence.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="근거 데이터">
                  {finding.evidence.map((item, index) => (
                    <li key={`${item.seriesId}-${index}`} className="border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] leading-snug">
                      <span className="font-bold">{item.label}</span>{" "}
                      <span className="tnum font-mono">
                        {item.value !== null ? fmtNumber(item.value, Math.abs(item.value) >= 100 ? 1 : 2) : "—"} {item.unit}
                      </span>{" "}
                      <span className="text-[var(--dim)]">{item.date} · {item.seriesId}</span>
                      {item.sourceUrl && (
                        <>
                          {" "}
                          <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">
                            원문
                          </a>
                        </>
                      )}
                      {item.note && <span className="block text-[var(--dim)]">{item.note}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      </section>

      <section aria-label="차트" className="mt-2">
        <SectionTitle>차트</SectionTitle>
        <div className="grid gap-4 lg:grid-cols-2">
          {report.charts.map((chart) => (
            <MultiSeriesChart
              key={chart.title}
              title={chart.title}
              unitLabel={chart.unit}
              rows={chart.rows}
              series={chart.series}
              note={chart.note}
            />
          ))}
        </div>
      </section>

      <div className="mt-2 grid gap-x-10 lg:grid-cols-2">
        <TextSection title="역사적 비교" items={report.historicalComparison} />
        <TextSection title="경제적 메커니즘" items={report.mechanisms} />
        <TextSection title="대안적 설명" items={report.alternatives} />
        <TextSection title="불확실성과 데이터 한계" items={report.uncertainties} />
      </div>

      <TextSection title="앞으로 확인할 변수" items={report.watchNext} />

      <section aria-label="공식 출처와 원문 링크" className="mt-2">
        <SectionTitle>공식 출처와 원문</SectionTitle>
        <ul className="grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
          {report.sources.map((source) => (
            <li key={`${source.label}-${source.url}`} className="leading-relaxed">
              <a href={source.url} target="_blank" rel="noreferrer" className="font-semibold text-[var(--accent)] underline underline-offset-2">
                {source.label}
              </a>
              {source.date && <span className="ml-1 text-[11px] text-[var(--dim)]">기준 {source.date}</span>}
            </li>
          ))}
        </ul>
      </section>
    </article>
  );
}

function TextSection({ title, items }: { title: string; items: string[] }) {
  return (
    <section aria-label={title} className="mt-2">
      <SectionTitle>{title}</SectionTitle>
      <ul className="space-y-2">
        {items.map((item, index) => (
          <li key={index} className="flex gap-2 text-sm leading-[1.7]">
            <span aria-hidden className="mt-[9px] h-1 w-1 shrink-0 bg-[var(--bronze)]" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function InspectionView({ workspace }: { workspace: ResearchWorkspace }) {
  const inspection = workspace.inspection;
  return (
    <div>
      <SectionTitle>분석 전 데이터 검사</SectionTitle>
      <div className="space-y-2">
        {inspection.summary.map((item, index) => (
          <p key={index} className="border-l-2 border-[var(--bronze)] pl-3 text-sm leading-[1.7]">{item}</p>
        ))}
      </div>

      <SectionTitle>핵심 시리즈 검사</SectionTitle>
      <div className="grid gap-2 md:grid-cols-2">
        {inspection.rows.map((row) => (
          <div key={row.id} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="text-sm font-bold">{row.titleKo}</h4>
              <span className="font-mono text-[11px] text-[var(--dim)]">{row.id}</span>
            </div>
            <p className="tnum mt-1 text-sm">
              최신 <strong>{fmtNumber(row.latestValue, 3)} {row.unit}</strong>{" "}
              <span className="text-[var(--dim)]">({row.latestDate ?? "—"})</span>
            </p>
            <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
              <div>최초 관측 <span className="font-mono">{row.firstDate ?? "—"}</span></div>
              <div>관측 {fmtNumber(row.count, 0)}개</div>
              <div>{row.frequency} · {row.seasonal}</div>
              <div>결측 구간 {row.gapCount}개 · 최장 {row.longestGapDays}일</div>
            </dl>
            <p className="mt-1 text-[12px] leading-relaxed">{row.definitionNote}</p>
            <p className="mt-1 text-[12px] font-bold text-[var(--accent)]">
              {row.verdict} · {row.vintage}{" "}
              <a href={row.sourceUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">원본</a>
            </p>
          </div>
        ))}
      </div>

      <SectionTitle>비교 가능 기간</SectionTitle>
      <div className="grid gap-2 md:grid-cols-2">
        {inspection.comparability.map((item) => (
          <div key={item.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <h4 className="text-sm font-bold">
              {item.labelKo}
              {item.commonFrom && <span className="ml-2 font-mono text-[11px] font-medium text-[var(--dim)]">공통 시작 {item.commonFrom}</span>}
            </h4>
            <p className="mt-1 text-sm leading-relaxed">{item.note}</p>
          </div>
        ))}
      </div>

      <SectionTitle>실제 지수와 ETF 대리지표</SectionTitle>
      <div className="grid gap-2 md:grid-cols-3">
        {inspection.indexVsEtf.map((item) => (
          <div key={item.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <h4 className="text-sm font-bold">{item.labelKo}</h4>
            <p className="tnum mt-1 text-sm leading-relaxed">
              겹침 {item.overlapFrom ?? "—"}~{item.overlapTo ?? "—"}
              <br />지수 {fmtSigned(item.indexReturnPct, 1, "%")} · ETF {fmtSigned(item.etfReturnPct, 1, "%")}
              <br />차이 {fmtSigned(item.differencePct, 2, "%p")}
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{item.note}</p>
          </div>
        ))}
      </div>

      <SectionTitle>XBRL 재무 데이터 검사</SectionTitle>
      <div className="grid gap-2 md:grid-cols-3">
        {inspection.xbrl.map((item) => (
          <div key={item.ticker} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <h4 className="text-sm font-bold">{item.ticker} <span className="font-medium text-[var(--dim)]">사실 {fmtNumber(item.factCount, 0)}건</span></h4>
            <p className="mt-1 text-sm leading-relaxed">
              최신 연간 매출 {item.latestRevenueAnnual}
              <br />최신 분기 매출 {item.latestRevenueQuarter}
            </p>
            <p className="tnum mt-1 text-[12px] text-[var(--dim)]">
              충돌 {item.conflictCount}건 · 수정 {item.revisionCount}건 · 단위 불일치 {item.unitMismatchCount}건 · 오래된 후보 {item.staleCandidateCount}개
            </p>
            <p className="mt-1 text-[12px] leading-relaxed">{item.note}</p>
            {item.sourceUrl && (
              <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="text-[12px] font-bold text-[var(--accent)] underline underline-offset-2">
                SEC 공시 원문
              </a>
            )}
          </div>
        ))}
      </div>

      <SectionTitle>빈티지·수정치 검사</SectionTitle>
      {inspection.vintages.length === 0 ? (
        <EmptyState>검사 대상 빈티지가 아직 수집되지 않았습니다.</EmptyState>
      ) : (
        <div className="grid gap-2 md:grid-cols-2">
          {inspection.vintages.map((item) => (
            <div key={item.id} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
              <h4 className="text-sm font-bold">{item.titleKo} <span className="font-mono text-[11px] font-medium text-[var(--dim)]">{item.id}</span></h4>
              <p className="tnum mt-1 text-sm leading-relaxed">
                관측기간 {item.periodDate} · 최초 공개 {item.firstReleaseDate}
                <br />최초값 {fmtNumber(item.firstValue, 3)} → 현재값 {fmtNumber(item.latestValue, 3)}
              </p>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{item.revisionNote}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MethodsView({ workspace }: { workspace: ResearchWorkspace }) {
  return (
    <div>
      <SectionTitle>정량 분석 도구와 실제 적용 결과</SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        지표 성격에 맞는 방법만 선택했습니다. 금리·스프레드는 %p 변화, 가격은 로그수익률, 가격지수는 전년동월비, 고용은 월 증감으로 변환합니다.
      </p>
      <div className="mt-3 space-y-3">
        {workspace.methods.map((method) => (
          <section key={method.id} aria-label={method.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3 sm:px-4">
            <h4 className="headline text-lg font-bold">{method.labelKo}</h4>
            <dl className="mt-2 grid gap-x-6 gap-y-1 text-[13px] leading-relaxed md:grid-cols-2">
              <div><dt className="inline font-bold">계산식 </dt><dd className="inline">{method.formula}</dd></div>
              <div><dt className="inline font-bold">적용 대상 </dt><dd className="inline">{method.appliesTo}</dd></div>
              <div><dt className="inline font-bold">적용 금지 </dt><dd className="inline">{method.notFor}</dd></div>
              <div><dt className="inline font-bold">기간·표본 </dt><dd className="inline">{method.window} · {method.sample}</dd></div>
              <div><dt className="inline font-bold">결측 처리 </dt><dd className="inline">{method.missingHandling}</dd></div>
              <div><dt className="inline font-bold">한계 </dt><dd className="inline">{method.limitation}</dd></div>
            </dl>
            <ul className="mt-3 divide-y divide-[var(--border)] border-t border-[var(--border)]">
              {method.results.map((result) => (
                <li key={result.label} className="py-2 text-sm leading-relaxed">
                  <span className="font-bold">{result.label}</span>{" "}
                  <span className="tnum font-mono text-[13px]">{result.value}</span>
                  <span className="block text-[12px] text-[var(--dim)]">{result.detail}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function DomainsView({ workspace }: { workspace: ResearchWorkspace }) {
  return (
    <div>
      <SectionTitle>경제 상태: 11개 영역 독립 분석</SectionTitle>
      <div className="space-y-2">
        {workspace.domainSynthesis.map((item, index) => (
          <p key={index} className="border-l-2 border-[var(--bronze)] pl-3 text-sm leading-[1.7]">{item}</p>
        ))}
      </div>
      <div className="mt-4 space-y-3">
        {workspace.domains.map((domain) => (
          <section key={domain.id} aria-label={domain.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3 sm:px-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="headline text-lg font-bold">{domain.labelKo}</h4>
              <span className="text-sm font-bold text-[var(--accent)]">{domain.judgment}</span>
            </div>
            <p className="mt-1.5 text-sm leading-[1.75]">{domain.synthesis}</p>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              <strong className="text-[var(--text)]">지표 간 불일치:</strong> {domain.disagreement}
            </p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {domain.indicators.map((indicator) => (
                <div key={indicator.id} className="border border-[var(--border)] px-2.5 py-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[12px] font-bold leading-snug">{indicator.labelKo}</span>
                    <span className="tnum shrink-0 font-mono text-[13px] font-bold">{indicator.display}</span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--dim)]">
                    기준 {indicator.date ?? "—"} · {indicator.direction}
                    <br />{indicator.speed}
                    <br />{indicator.historicalPosition}{" "}
                    <a href={indicator.sourceUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">
                      원본
                    </a>
                  </p>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function RegimesView({ workspace }: { workspace: ResearchWorkspace }) {
  return (
    <div>
      <SectionTitle>역사적 국면 비교</SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">{workspace.regimeNote}</p>

      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {workspace.regimeMetrics.map((metric) => (
          <div key={metric.key} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <h4 className="text-sm font-bold">{metric.labelKo}</h4>
            <p className="tnum mt-1 text-sm leading-relaxed">
              최신 {fmtNumber(metric.currentLatest, 2)}{metric.unit} ({metric.currentDate ?? "—"})
              <br />최근 12개월 평균 {fmtNumber(metric.current12mMean, 2)}{metric.unit}
              <br /><span className="text-[var(--dim)]">단일 지표 거리상 가장 가까운 국면: {metric.closestRegime ?? "계산 불가"}</span>
            </p>
          </div>
        ))}
      </div>

      <div className="mt-3 space-y-3">
        {workspace.regimes.map((regime) => (
          <section key={regime.id} aria-label={regime.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3 sm:px-4">
            <h4 className="headline text-lg font-bold">
              {regime.labelKo} <span className="font-mono text-[12px] font-medium text-[var(--dim)]">{regime.from}~{regime.to}</span>
            </h4>
            <p className="mt-1 text-sm leading-relaxed"><strong>선정 근거:</strong> {regime.rationaleKo}</p>
            <p className="mt-1 text-sm leading-relaxed"><strong>현재와의 구조 차이:</strong> {regime.structuralDifference}</p>
            <ul className="mt-2 grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
              {workspace.regimeMetrics.map((metric) => (
                <li key={metric.key} className="tnum flex justify-between gap-2 border-b border-[var(--border)] py-1">
                  <span>{metric.labelKo}</span>
                  <span className="font-mono">
                    {fmtNumber(regime.values[metric.key], 2)}{metric.unit}
                    <span className="ml-1 text-[10px] text-[var(--dim)]">n={regime.sampleCounts[metric.key] ?? 0}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <SectionTitle>시장 간 상호작용</SectionTitle>
      <div className="space-y-3">
        {workspace.interactions.map((item) => (
          <section key={item.id} aria-label={item.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3 sm:px-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="headline text-lg font-bold">{item.labelKo}</h4>
              <span className="tnum font-mono text-sm font-bold">
                전체 {fmtNumber(item.fullCorrelation, 2)} · 이동({item.rollingWindow}) {fmtNumber(item.rollingLatest, 2)}
              </span>
            </div>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              {item.method} · 공통 표본 {fmtNumber(item.n, 0)}개 ({item.commonFrom ?? "—"}~{item.commonTo ?? "—"}) ·
              이동 상관 범위 {fmtNumber(item.rollingMin, 2)}~{fmtNumber(item.rollingMax, 2)}
            </p>
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="부분 표본 상관">
              {item.subsamples.map((sample) => (
                <li key={sample.label} className="border border-[var(--border)] px-2 py-1 text-[11px]">
                  {sample.label} <span className="tnum font-mono font-bold">{fmtNumber(sample.value, 2)}</span>
                  <span className="text-[var(--dim)]"> (n={fmtNumber(sample.n, 0)})</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-sm leading-relaxed"><strong>전달 경로:</strong> {item.transmission}</p>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              <strong className="text-[var(--text)]">증거 강도:</strong> {item.evidenceStrength} · {item.caveat}
            </p>
          </section>
        ))}
      </div>

      <SectionTitle>발표 전후 이벤트 스터디</SectionTitle>
      <div className="grid gap-2 md:grid-cols-2">
        {workspace.eventStudies.map((study) => (
          <div key={study.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
            <h4 className="text-sm font-bold">{study.labelKo} <span className="font-medium text-[var(--dim)]">사건 {study.eventCount}건</span></h4>
            <p className="tnum mt-1 font-mono text-[13px] leading-relaxed">
              발표 전 5일 {fmtSigned(study.preReturnPct, 2, "%")} · 발표일 {fmtSigned(study.eventReturnPct, 2, "%")} ·
              발표 후 5일 {fmtSigned(study.postReturnPct, 2, "%")} · 국채 10년물 {fmtSigned(study.yieldChangePp, 3, "%p")}
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{study.method} {study.caveat}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function AuditView({ workspace }: { workspace: ResearchWorkspace }) {
  const statusLabel = { pass: "통과", warn: "경고", fail: "실패" } as const;
  const statusClass = {
    pass: "bg-[var(--ok-bg)] text-[var(--ok)]",
    warn: "bg-[var(--warn-bg)] text-[var(--warn)]",
    fail: "bg-[var(--bad-bg)] text-[var(--bad)]",
  } as const;
  return (
    <div>
      <SectionTitle
        right={
          <span className="text-[11px] text-[var(--dim)]">
            통과 {workspace.audit.passCount} · 경고 {workspace.audit.warnCount} · 실패 {workspace.audit.failCount}
          </span>
        }
      >
        보고서 자체 감사
      </SectionTitle>
      <div className="space-y-2">
        {workspace.audit.checks.map((check) => (
          <section key={check.id} aria-label={check.labelKo} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className={`px-1.5 py-0.5 text-[11px] font-black ${statusClass[check.status]}`}>
                {statusLabel[check.status]}
              </span>
              <h4 className="text-sm font-bold">{check.labelKo}</h4>
            </div>
            <p className="mt-1 text-sm leading-relaxed">{check.evidence}</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">{check.implication}</p>
          </section>
        ))}
      </div>

      <SectionTitle>답하지 못한 중요 경제 질문과 다음 개발 우선순위</SectionTitle>
      <div className="space-y-2">
        {workspace.unanswered.map((item) => (
          <section key={item.question} aria-label={item.question} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="bg-[var(--surface-alt)] px-1.5 py-0.5 text-[11px] font-black">우선순위 {item.priority}</span>
              <span className="text-[12px] font-bold text-[var(--accent)]">{item.cause}</span>
              <h4 className="text-sm font-bold">{item.question}</h4>
            </div>
            <p className="mt-1 text-sm leading-relaxed">{item.why}</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
              <strong className="text-[var(--text)]">다음 단계:</strong> {item.nextStep}
            </p>
          </section>
        ))}
      </div>
    </div>
  );
}
