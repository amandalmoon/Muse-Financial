// Agent-task messages for connector/schedule collection. Extracted
// from actions.ts (giant-file budget); the runId is embedded so the
// ingest callback can prove which execution it belongs to.
import {
  INSTRUMENTS, RELEASE_CALENDAR, SERIES_CATALOG, VINTAGE_SERIES,
} from "./providers";

export type ConnectorJob = "fred" | "bea" | "congress" | "fred-vintages" | "fred-releases" | "finnhub";

export function buildConnectorTaskMessage(job: ConnectorJob, watchTickers: string[] = [], quotesOnly = false, rotationSymbols: string[] = [], runId?: number): string {
  const guard =
    (runId ? `주입 액션을 호출할 때 runId=${runId}를 반드시 함께 보내라. 다른 실행의 runId를 쓰지 마라. ` : "") +
    "API 키를 직접 읽거나 출력하거나 다른 주소로 보내지 마라. 헬퍼 실행 자체가 실패해 파일이 없으면 실패 사유를 그대로 보고하고 종료해라. 임의의 값으로 대체하지 마라. 주입 액션을 호출할 때는 sha256sum으로 구한 파일 체크섬을 payloadSha256으로, 실행·구간마다 새로 만든 idempotencyKey(예: 작업명-날짜시각-체크섬 앞 12자)를 함께 보내라. 같은 호출을 재시도할 때는 같은 키를 쓰고, 응답에 duplicate=true가 오면 이미 저장된 것이니 다시 보내지 마라.";
  if (job === "fred") {
    const seriesIds = SERIES_CATALOG.filter((d) => d.provider === "fred")
      .map((d) => d.seriesId)
      .join(",");
    const start = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return [
      "Financial Intelligence Space의 FRED 데이터 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_observations.py --series ${seriesIds} --start ${start} --out /tmp/fred_observations.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면(일부 시리즈가 실패해도) ingestConnectorData 액션을 provider="fred", payloadBase64={"$file": "/tmp/fred_observations.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "bea") {
    const year = new Date().getUTCFullYear();
    const years = [year - 6, year - 5, year - 4, year - 3, year - 2, year - 1, year].join(",");
    return [
      "Financial Intelligence Space의 BEA 데이터 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.bea/bin/bea_nipa.py --years ${years} --out /tmp/bea_nipa.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.bea 커넥터를 사용해 apps.bea.gov에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면(일부 표가 실패해도) ingestConnectorData 액션을 provider="bea", payloadBase64={"$file": "/tmp/bea_nipa.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "finnhub") {
    const symbols = [...new Set([...INSTRUMENTS.map((i) => i.key), ...watchTickers])].join(",");
    const earningsSymbols = quotesOnly ? "" : [...new Set(["AAPL", "NVDA", "MSFT", ...watchTickers, ...rotationSymbols])].join(",");
    return [
      "Financial Intelligence Space의 Finnhub 시세·실적 캘린더 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.finnhub/bin/finnhub_market.py --symbols ${symbols} --earnings-symbols ${earningsSymbols} --out /tmp/finnhub_market.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.finnhub 커넥터를 사용해 finnhub.io에만 인증 요청을 보낸다. 주요 ETF 대리지표·업종 ETF·개별 종목 시세와 실적 캘린더를 수집한다.",
      '2. 명령이 끝나면(일부 종목이 실패해도) ingestFinnhubData 액션을 payloadBase64={"$file": "/tmp/finnhub_market.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "congress") {
    return [
      "Financial Intelligence Space의 Congress.gov 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      "1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.congress-gov/bin/congress_bills.py --limit 30 --out /tmp/congress_bills.json",
      "   이 헬퍼는 Muse Secure Vault의 custom.congress-gov 커넥터를 사용해 api.congress.gov에만 인증 요청을 보낸다 (User-Agent + X-Api-Key 헤더). 최근 법안 30건의 상세·입법 활동·위원회와 위원회 청문회 일정을 수집한다.",
      '2. 명령이 끝나면 ingestCongressData 액션을 payloadBase64={"$file": "/tmp/congress_bills.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "fred-vintages") {
    const start = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return [
      "Financial Intelligence Space의 ALFRED 빈티지(수정치 이력) 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_vintages.py --mode vintages --series ${VINTAGE_SERIES.join(",")} --start ${start} --out /tmp/fred_vintages.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면 ingestVintages 액션을 payloadBase64={"$file": "/tmp/fred_vintages.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  return [
    "Financial Intelligence Space의 FRED 발표일정 수집 작업이다. 아래 절차를 정확히 실행해라.",
    "",
    `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_vintages.py --mode releases --releases ${RELEASE_CALENDAR.map((r) => r.releaseId).join(",")} --out /tmp/fred_releases.json`,
    "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
    '2. 명령이 끝나면 ingestReleaseCalendar 액션을 payloadBase64={"$file": "/tmp/fred_releases.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
    `3. ${guard}`,
  ].join("\n");
}

export function buildScheduleTaskMessage(watchTickers: string[], runId?: number): string {
  const today = new Date().toISOString().slice(0, 10);
  const tickers = [...new Set(["AAPL", "NVDA", "MSFT", ...watchTickers])].join(", ");
  return [
    "Financial Intelligence Space의 일정 수집 작업이다. 오늘은 " + today + " (UTC)이다. 아래 두 가지를 공식 원문으로 확인해 ingestCalendarEvents 액션으로 저장하라.",
    "",
    "## 1. BLS 발표 일정",
    "BLS 공식 일정 페이지(https://www.bls.gov/schedule/news_release/ 아래 cpi.htm, empsit.htm, ppi.htm, jolts.htm, eci.htm 등)를 직접 열어 향후 60일 안에 예정된 소비자물가지수(CPI), 고용상황(Employment Situation), 생산자물가지수(PPI), 구인·이직(JOLTS), 고용비용지수(ECI) 발표일과 동부시간 발표 시각(통상 08:30 ET)을 확인하라.",
    "각 일정을 source='bls', kind='indicator'로 저장하라. id는 'bls:<지표영문소문자>:<YYYY-MM-DD>' 형식, titleKo는 한국어 지표명 + ' 발표', referencePeriod는 측정 기간(예: '2026년 11월'), relatedSeries는 CPI='bls:CUSR0000SA0', 고용='bls:LNS14000000', PPI='bls:WPSFD49207' (JOLTS·ECI는 생략), sourceUrl은 확인한 BLS 페이지 URL, confirmed=true.",
    "",
    "## 2. 기업 실적 일정",
    `다음 기업의 다음 실적 발표 예정일을 각 기업 IR(투자자 관계) 공식 페이지에서 확인하라: ${tickers}.`,
    "IR 페이지에서 날짜가 확정 공지된 경우만 confirmed=true로 저장하라. 제3자 추정일뿐이면 confirmed=false로 표시하고 titleKo에 '(예정, 미확정)'을 붙여라. 날짜를 확인할 수 없는 기업은 넣지 마라.",
    "각 일정을 source='earnings', kind='earnings', id='earnings:<티커>:<YYYY-MM-DD>', titleKo='<티커> 실적 발표', eventTimeEt는 장전/장후가 공지된 경우 동부시간으로 환산해 넣고 아니면 생략, sourceUrl은 확인한 IR 페이지 URL로 저장하라.",
    "",
    "예상치(consensus)는 검증된 출처를 직접 확인한 경우에만 consensusValue와 consensusNote(출처명)를 함께 넣어라. 확인하지 못했으면 비워 둬라 — 추정값을 만들지 마라.",
    "확인한 일정이 하나도 없으면 ingestCalendarEvents를 호출하지 말고 그 사유를 보고하라.",
    ...(runId ? [`ingestCalendarEvents 호출 시 runId=${runId}를 반드시 함께 보내라.`] : []),
  ].join("\n");
}

