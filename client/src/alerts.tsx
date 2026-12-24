// Stage 2 realtime awareness: an alert center derived from stored
// data (see server/src/alerts.ts). The open page re-reads stored rows
// every minute, so a 5-minute quote collection or an hourly news
// collection shows up without a manual reload. Collection cadences
// themselves are unchanged — shortening them would multiply
// agent-task credit use, and no paid feed is introduced.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtKst, fmtNumber, fmtSigned, relativeTime, type AlertsData } from "./lib";
import { fetchAlerts } from "./query-scope";
import { MarketImpact, has, sPct } from "./impact";

export type { AlertsData };
export type AlertItem = AlertsData["alerts"][number];

export function useAlerts() {
  return useQuery({
    queryKey: ["alerts"],
    queryFn: fetchAlerts,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

const KIND_LABEL: Record<AlertItem["kind"], string> = {
  stale: "수집 지연",
  sla: "작업 SLA",
  price: "가격 급변",
  release: "지표·실적 발표",
  news: "중요 뉴스",
};

export function AlertButton({
  unseenCount,
  marketOpen,
  onClick,
}: {
  unseenCount: number;
  marketOpen: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={unseenCount > 0 ? `알림 열기, 확인하지 않은 알림 ${unseenCount}건` : "알림 열기"}
      className="relative flex min-h-11 items-center gap-2 border border-[var(--border-strong)] bg-[var(--surface)] px-3 text-[13px] font-bold"
    >
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full ${marketOpen ? "bg-[var(--ok)]" : "bg-[var(--dim)]"}`}
      />
      알림
      {unseenCount > 0 && (
        <span className="bg-[var(--bad)] px-1.5 py-0.5 text-[11px] font-black leading-none text-[var(--bg)]">
          {unseenCount}
        </span>
      )}
    </button>
  );
}

export function AlertsPanel({
  onOpenAlert,
  setNotice,
}: {
  onOpenAlert: (alert: AlertItem) => void;
  setNotice: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const alerts = useAlerts();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["alerts"] });

  const saveSettings = useMutation({
    mutationFn: (args: AlertsData["settings"]) => api.setAlertSettings(args),
    onSuccess: () => setNotice("알림 기준을 저장했습니다."),
    onError: () => setNotice("알림 기준 저장에 실패했습니다."),
    onSettled: invalidate,
  });
  const markSeen = useMutation({
    mutationFn: (ids: string[]) => api.markAlertsSeen({ ids }),
    onError: () => setNotice("알림 확인 처리에 실패했습니다."),
    onSettled: invalidate,
  });

  const data = alerts.data;
  const settings = data?.settings;

  const settingSelect = (
    label: string,
    value: number,
    options: { value: number; label: string }[],
    apply: (v: number) => void,
  ) => (
    <label className="flex items-center gap-2 text-[13px] font-bold">
      {label}
      <select
        aria-label={label}
        value={value}
        disabled={!settings || saveSettings.isPending}
        onChange={(e) => apply(Number(e.target.value))}
        className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-[13px] font-bold"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--border)] py-3">
        <p className="text-sm font-bold" role="status">
          {data ? data.marketLabelKo : "시장 상태 확인 중…"}
          {data?.quoteAsOf && (
            <span className="ml-2 font-medium text-[var(--dim)]">
              최신 시세 {fmtKst(data.quoteAsOf)} KST ({relativeTime(data.quoteAsOf)})
            </span>
          )}
        </p>
        {data && data.unseenCount > 0 && (
          <button
            type="button"
            disabled={markSeen.isPending}
            onClick={() => markSeen.mutate(data.alerts.filter((a) => !a.seen).map((a) => a.id))}
            className="border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50"
          >
            모두 확인
          </button>
        )}
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
        시세는 정규장 중 5분 간격, 뉴스는 장중 1시간 간격으로 수집되고, 열린 화면은 1분마다 저장본을
        다시 읽어 새 수집 결과를 반영합니다. 알림은 저장된 데이터에서 계산되며, 유료 실시간 피드는
        사용하지 않습니다.
      </p>

      {settings && (
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2" aria-label="알림 기준 설정">
          {settingSelect(
            "가격 급변 기본 기준",
            settings.priceMovePct,
            [1, 2, 3, 5].map((v) => ({ value: v, label: `±${v}% 이상` })),
            (v) => saveSettings.mutate({ ...settings, priceMovePct: v }),
          )}
          {settingSelect(
            "뉴스 중요도",
            settings.newsImportance,
            [3, 4, 5].map((v) => ({ value: v, label: `${v}/5 이상` })),
            (v) => saveSettings.mutate({ ...settings, newsImportance: v }),
          )}
          {settingSelect(
            "발표 예고 범위",
            settings.releaseLeadHours,
            [6, 12, 24, 48].map((v) => ({ value: v, label: `${v}시간 이내` })),
            (v) => saveSettings.mutate({ ...settings, releaseLeadHours: v }),
          )}
        </div>
      )}

      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
        분류(시가총액·유동성 등급)를 알림에도 적용합니다. 가격 급변 기준은 기본값에 핵심급 1배·확장급
        1.5배·관찰급 2배를 적용하고, 제외급·미분류는 관심 종목일 때만 알립니다. 실적 발표 알림은
        핵심급 기업과 관심 종목만 포함하며, 임박한 실적이 7건 이상이면 한 건으로 묶어 표시합니다.
      </p>

      {data && data.gradeBreadth.rows.length > 0 && (
        <div className="mt-3">
          <h3 className="text-[13px] font-black">
            등급별 시장 폭{" "}
            <span className="font-bold text-[var(--dim)]">
              최신 일봉 {data.gradeBreadth.asOfDate ?? "—"} · 1일 수익률, 배당 제외
            </span>
          </h3>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">등급</th>
                  <th className="px-2 py-1.5 text-right">종목</th>
                  <th className="px-2 py-1.5 text-right">상승/하락</th>
                  <th className="px-2 py-1.5 text-right">중앙값 1일</th>
                  <th className="hidden px-2 py-1.5 text-right sm:table-cell">시총가중 1일</th>
                  <th className="hidden px-2 py-1.5 lg:table-cell">읽는 방식</th>
                </tr>
              </thead>
              <tbody>
                {data.gradeBreadth.rows.map((r) => (
                  <tr key={r.grade} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-black">{r.labelKo}</td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">{fmtNumber(r.count, 0)}</td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">{r.advancers}/{r.decliners}</td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">
                      {r.medianRet1d !== null ? fmtSigned(r.medianRet1d, 2, "%") : "표본 부족"}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                      {r.capRet1d !== null ? fmtSigned(r.capRet1d, 2, "%") : "—"}
                    </td>
                    <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">{r.methodKo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-1 text-[12px] text-[var(--dim)]">
            시총가중은 핵심급만 계산합니다. 확장급 이하는 표본이 작아 중앙값과 상승/하락 개수로 읽고,
            표본 5개 미만 등급은 중앙값을 만들지 않습니다.
          </p>
          <MarketImpact
            title="등급별 시장 폭 결과의 시장 영향"
            items={data.gradeBreadth.rows.map((r) => {
              if (!has(r.medianRet1d) || r.count === 0) return null;
              const advRatio = r.advancers / r.count;
              const breadth = advRatio >= 0.65
                ? "상승 종목이 넓게 퍼진 움직임이라 지수 방향의 질이 좋은 구조입니다. 다만 과열이 쌓이면 차익 매물이 넓게 나올 수 있습니다"
                : advRatio <= 0.35
                  ? "하락 종목이 넓게 퍼진 움직임이라 종목 선별보다 시장 전체 요인(금리·위험선호)이 지배하는 국면입니다. 분산 효과가 약해지는 구간입니다"
                  : "상승·하락이 갈리는 혼조 국면이라, 자금이 어느 등급·섹터로 이동하는지가 다음 방향의 단서가 됩니다";
              const capGap = has(r.capRet1d)
                ? ` 시총가중 ${sPct(r.capRet1d, 2)}와 중앙값의 차이 ${fmtSigned(r.capRet1d - r.medianRet1d, 2, "%p")}는 ${r.capRet1d > r.medianRet1d ? "대형주가 지수를 끌어올리고 있어 소수 종목 쏠림을 확인해야 한다는" : r.capRet1d < r.medianRet1d ? "대형주가 지수를 눌러 중앙값보다 약하다는" : "대형주와 전형적 종목이 비슷하게 움직였다는"} 뜻입니다.`
                : "";
              return {
                label: `${r.labelKo} 중앙값 ${sPct(r.medianRet1d, 2)} · 상승 ${r.advancers}/${r.count}`,
                text: `${breadth}.${capGap} 하루 폭만으로 추세를 단정할 수는 없고, 며칠 연속 같은 방향인지가 중요합니다.`,
              };
            })}
          />
        </div>
      )}

      {alerts.isPending && <p className="py-6 text-sm text-[var(--dim)]">알림을 계산하는 중입니다…</p>}
      {alerts.error && (
        <p className="mt-3 bg-[var(--bad-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--bad)]" role="alert">
          알림을 불러오지 못했습니다. 잠시 후 다시 열어보세요.
        </p>
      )}
      {data && data.alerts.length === 0 && (
        <p className="py-6 text-sm leading-relaxed text-[var(--dim)]">
          현재 기준에 걸리는 알림이 없습니다. 가격 급변·중요 뉴스·임박한 발표가 생기면 여기에
          표시됩니다.
        </p>
      )}
      {data && data.alerts.length > 0 && (
        <ul className="mt-2">
          {data.alerts.map((alert) => (
            <li key={alert.id} className="border-b border-[var(--border)]">
              <button
                type="button"
                onClick={() => {
                  if (!alert.seen) markSeen.mutate([alert.id]);
                  onOpenAlert(alert);
                }}
                aria-label={`${KIND_LABEL[alert.kind]} 알림 열기: ${alert.titleKo}`}
                className="block w-full py-3 text-left"
              >
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold text-[var(--dim)]">
                  <span className={alert.kind === "stale" || alert.kind === "sla" ? "text-[var(--bad)]" : "text-[var(--accent)]"}>
                    {KIND_LABEL[alert.kind]}
                  </span>
                  {!alert.seen && <span className="bg-[var(--bad)] px-1 py-px text-[var(--bg)]">새 알림</span>}
                  {alert.gradeLabelKo && (
                    <span className="border border-[var(--border-strong)] px-1 py-px">{alert.gradeLabelKo}</span>
                  )}
                  {alert.atIso && <span>{fmtKst(alert.atIso)} KST · {relativeTime(alert.atIso)}</span>}
                </span>
                <span className={`mt-0.5 block text-[15px] font-bold leading-snug ${alert.seen ? "text-[var(--dim)]" : ""}`}>
                  {alert.titleKo}
                </span>
                <span className="mt-0.5 block text-[13px] leading-relaxed text-[var(--dim)]">
                  {alert.detailKo}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
