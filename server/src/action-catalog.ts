// P1-1 action classification. Every published action is classified
// exactly once as read / write / collect / ingest / research, with
// risk flags for the high-risk classes. scripts/check.mjs fails the
// build if a defineAction exists without a catalog entry (or the
// reverse), so a new action cannot silently join the flat surface.
//
// Protection summary (enforced in the handlers, not just documented):
// - destructive deletes: confirm=true required + optional
//   idempotency key (server/src/idempotency.ts).
// - expensive collection: optional idempotency key, on top of the
//   existing job lease / source gates / resumable chunking.
// - base64 ingest: optional payload SHA-256 checksum (verified) +
//   idempotency key; identical payloads are deduped for 30 minutes
//   even without a key.
// - research: the frozen research layer; manual invocation only,
//   no scheduled caller.

export type ActionCategory = "read" | "write" | "collect" | "ingest" | "research";

export interface ActionCatalogEntry {
  category: ActionCategory;
  risk?: "destructive" | "expensive";
  confirm?: boolean;
  idempotency?: boolean;
  checksum?: boolean;
  noteKo?: string;
}

export const CATEGORY_LABELS_KO: Record<ActionCategory, string> = {
  read: "읽기",
  write: "쓰기",
  collect: "수집",
  ingest: "주입",
  research: "연구(동결)",
};

const read = (noteKo?: string): ActionCatalogEntry => ({ category: "read", noteKo });
const write = (noteKo?: string): ActionCatalogEntry => ({ category: "write", noteKo });
const collect = (noteKo?: string): ActionCatalogEntry => ({ category: "collect", noteKo });
const expensiveCollect = (noteKo: string): ActionCatalogEntry => ({
  category: "collect", risk: "expensive", idempotency: true, noteKo,
});
const base64Ingest = (): ActionCatalogEntry => ({
  category: "ingest", idempotency: true, checksum: true,
  noteKo: "base64 파일 채널, 동일 파일 30분 중복 거부",
});
const structuredIngest = (noteKo: string): ActionCatalogEntry => ({
  category: "ingest", noteKo,
});
const destructive = (noteKo: string): ActionCatalogEntry => ({
  category: "write", risk: "destructive", confirm: true, idempotency: true, noteKo,
});
const research = (noteKo?: string): ActionCatalogEntry => ({ category: "research", noteKo });
const expensiveResearch = (noteKo: string): ActionCatalogEntry => ({
  category: "research", risk: "expensive", noteKo,
});

export const ACTION_CATALOG: Record<string, ActionCatalogEntry> = {
  // ---- read: stored data only, no external calls, no writes ----
  getState: read(),
  getDashboard: read("버전 토큰 폴링(P0-2)"),
  getNews: read(),
  getNewsDetail: read(),
  getIndicatorSeries: read(),
  getPolicy: read(),
  getSources: read(),
  getDataCatalog: read(),
  getAnalysis: read(),
  getBills: read(),
  getVintages: read(),
  getCalendar: read(),
  getOperations: read(),
  getActionCatalog: read("이 분류표 자체"),
  getIntegrityAudit: read("FK·CHECK 위반 집계(P1-2)"),
  getP22Measurement: read("시점 이력·보안 마스터 측정(P2-2a, 읽기 전용)"),
  getSecurityMaster: read("보안 마스터 상태·검토 목록(P2-2b)"),
  getGradeUniverseHistory: read("등급·유니버스 이력 상태(P2-2c)"),
  getAttributeHistory: read("주식수·시가총액·지수·분류 이력 상태(4단계)"),
  getPointInTime: read("기준일 시점 조회: 재무 공시일·컨센서스 개정·등급 구간(P2-2d)"),
  getAlerts: read("버전 토큰 폴링(P0-2)"),
  getFreeDataOverview: read(),
  getTickerFreeData: read(),
  getCotHistory: read(),
  get13FManager: read(),
  getCoverage: read("저장 감사만 읽음, 신선도 표시"),
  getHistoricalEvents: read(),
  getHistoricalStats: read(),
  getPricePanel: read(),
  getPriceChart: read("종목 가격 차트 OHLCV·조정종가·기업행동"),
  getRegimeComparison: read(),
  getCompanyFinancials: read(),
  getFinancialCoverage: read(),
  getPractitionerStock: read(),
  getPractitionerMarket: read(),
  getAdjustedCoverage: read(),
  getTotalReturn: read(),
  getSecFilingStream: read(),
  getQuarantineQueue: read(),
  getPortfolioLedger: read(),
  getPolicyLiquidity: read(),
  getTickerNews: read(),
  getWorkspaceLayout: read("버전 필드 포함(P1-4)"),
  exportData: read("CSV 내보내기"),
  getChartAnnotations: read(),
  getConsensus: read(),
  getOptionChainStatus: read(),
  getTerminalState: read("버전 필드 포함(P1-4)"),
  getShellState: read("서버 정본 셸 상태(P1-4)"),
  getScreener: read(),
  getOverlay: read(),
  getPortfolio: read(),
  getPortfolioOptimization: read(),
  getYieldCredit: read(),
  getTop500: read(),
  getFullUniverse: read(),

  // ---- write: user state and derived-state maintenance ----
  setContactEmail: write(),
  setNewsState: write("읽음·북마크"),
  addWatch: write(),
  removeWatch: destructive("관심 해제 + 저장 시세 행 삭제"),
  setOperationJobEnabled: write("수집 작업 켜기/끄기(운영 토글)"),
  setAlertSettings: write(),
  markAlertsSeen: write(),
  syncQuarantineQueue: write("격리 큐 동기화(파생)"),
  setQuarantineReview: write(),
  setQuarantineReviewBulk: write("격리 큐 선택 일괄 처분(게이트 해제 아님)"),
  addPortfolioTransaction: write("거래 원장 기록"),
  deletePortfolioTransaction: destructive("원장 항목 삭제"),
  setPortfolioTargets: write(),
  tagNewsTickers: write("뉴스 티커 태깅(파생)"),
  setNewsTickerTag: write("수동 태그가 자동 태그를 승격(P0-4)"),
  setWorkspaceLayout: write("baseVersion 불일치 시 거부(P1-4)"),
  addChartAnnotation: write(),
  deleteChartAnnotation: destructive("차트 주석 삭제"),
  syncConsensusSnapshots: write("값 변경 시에만 개정 스냅샷 추가(P0-4)"),
  saveTerminalState: write("baseVersion 불일치 시 거부(P1-4)"),
  saveShellState: write("마지막 이동 우선, 버전 증가(P1-4)"),
  refreshCoverageAudit: write("커버리지 감사 재계산·저장 (getCoverage에서 분리)"),
  warmAnalysisSnapshots: write("스냅샷 캐시 채우기·실제 저장 상태 보고(회귀 수정)"),
  syncSecurityMaster: write("보안 ID 발급·동기화, 멱등(P2-2b)"),
  recordGradeUniverseHistory: write("등급·유니버스 이력 기록, 멱등(P2-2c)"),
  recordAttributeHistory: write("주식수·시가총액·지수·분류 이력 기록, 멱등(4단계)"),

  // ---- collect: external sources; expensive ones take a key ----
  refreshFilings: collect(),
  refreshProvider: collect("제공처별 게이트"),
  refreshAllData: expensiveCollect("전체 수집 진입점. 5분 재실행 가드"),
  runOperationJob: collect("작업 리스·하트비트(P0-3)"),
  runScheduledQuotes: collect("예약 작업 진입점"),
  runScheduledNews: collect("예약 작업 진입점"),
  runScheduledOps: collect("예약 작업 진입점"),
  runScheduledReleases: collect("예약 작업 진입점"),
  runWeeklyAnalysis: collect("에이전트 작업 시작"),
  collectFreeData: expensiveCollect("리스 + 소스별 6시간 게이트"),
  collectCusipLinks: expensiveCollect("SEC FTD 파일 누적·CUSIP 확정, 멱등 키(P2-2e)"),
  refreshCompanyFinancials: collect("종목 단위 SEC 수집"),
  collectFinancialsBatch: expensiveCollect("청크 재개형. 청크마다 새 키 사용"),
  collectAdjustedPrices: collect(),
  collectSecStream: collect(),
  collectAuctionResults: collect(),
  bootstrapRoadmapData: expensiveCollect("초기/주간 부트스트랩"),
  collectTop500: expensiveCollect("청크 재개형. 청크마다 새 키 사용"),
  collectFullUniverse: expensiveCollect("청크 재개형. 청크마다 새 키 사용"),
  runBackfill: expensiveCollect("체크포인트 소급 수집"),

  // ---- ingest: agent-task results landing in the store ----
  ingestConnectorData: base64Ingest(),
  ingestFinnhubData: base64Ingest(),
  ingestCongressData: base64Ingest(),
  ingestVintages: base64Ingest(),
  ingestReleaseCalendar: base64Ingest(),
  ingestCoverageAudit: base64Ingest(),
  ingestNews: structuredIngest("구조화 인자. eventKey upsert로 중복 흡수"),
  ingestCalendarEvents: structuredIngest("구조화 인자. 자연키 upsert"),
  ingestHistoricalEvents: structuredIngest("구조화 인자. 자연키 upsert"),
  ingestWeeklyAnalysis: structuredIngest("구조화 인자"),
  ingestEmpiricalCompletion: structuredIngest("구조화 인자. 동결 연구층"),

  // ---- research: frozen layer, manual invocation only ----
  listResearchTools: research(),
  runResearchTool: research(),
  runResearchAgent: expensiveResearch("모델·도구 실행. 수동 전용"),
  getAgentRuns: research(),
  discoverHypotheses: expensiveResearch("모델 실행. 수동 전용"),
  runReproductionTests: research(),
  prepareBenchmarkSet: research(),
  startBenchmarkExperiment: research(),
  runBenchmarkCell: research(),
  runBenchmarkExperiment: expensiveResearch("모델 실행. 수동 전용"),
  runBenchmarkPilot: expensiveResearch("모델 실행. 수동 전용"),
  updateImprovementCandidate: research(),
  getResearchVersions: research(),
  getEmpiricalWorkspace: research(),
  runEmpiricalStage: research(),
  completeEmpiricalResearch: expensiveResearch("모델 실행. 수동 전용"),
  getInstituteWorkspace: research(),
  runInstituteEngine: research(),
  addHypothesis: research(),
  updateHypothesis: research(),
  addForecast: research(),
  recordForecastActual: research(),
  getIntelligenceWorkspace: research(),
  runIntelligenceAudit: research(),
  searchExperience: research(),
  addExperience: research(),
  updateResearchQuestion: research(),
  addBenchmarkProblem: research(),
  recordBenchmarkRun: research(),
  getResearchWorkspace: research(),
  getResearchReportHeads: read("홈 보고서 버튼용 저장 번들 머리글(읽기 전용, 생성 안 함)"),
  generateResearchReports: research(),
  getFrozenResearchStatus: research("동결 연구층 경계·기록 행수·파일럿 상태(P2-3, 읽기 전용)"),
  // ---- P2-4 observability & recovery ----
  reportActionTelemetry: write("클라이언트 측정 액션 지연 배치 기록(P2-4)"),
  reportClientError: write("클라이언트 오류 보고, 지문 중복 제거(P2-4)"),
  getObservability: read("지연 집계·오류 보고·보존 정책·복원 절차/훈련 기록(P2-4, 읽기 전용)"),
  runRetentionPrune: write("로그 보존 상한 즉시 적용, 데이터/동결 기록 제외(P2-4)"),
  recordRestoreDrill: write("백업 복원 훈련 결과 기록(P2-4)"),
  // ---- operations verification bundle ----
  getOperationsVerification: read("운영 검증 최근 기록·판정 기준(읽기 전용)"),
  getCompletenessMatrix: read("도메인×등급 완결성 매트릭스·출처 가격 대조(1단계, 읽기 전용)"),
  getEmptyLoopStatus: read("빈 루프 가동·대기·비활성 상태와 사유(5단계, 읽기 전용)"),
  getForecastLoop: read("예측 기록·평가 루프 상태·채점·보정(읽기 전용)"),
  runForecastLoop: write("예측 평가 + 주간 시스템 예측 발행(저장 데이터만, 멱등)"),
  addManualForecast: write("수동 판단 예측 사전 고정(수정 불가)"),
  reviewForecast: write("평가된 예측의 실패 원인·대안 설명·교훈 기록(1회)"),
  runOperationsVerification: expensiveCollect("실제 저장소 운영 검증 + 범위 확장(CUSIP·컨센서스·게이트 미러 정리), 멱등 키"),
};

export function protectionKo(entry: ActionCatalogEntry): string {
  const parts: string[] = [];
  if (entry.confirm) parts.push("확인 절차(confirm)");
  if (entry.idempotency) parts.push("멱등성 키");
  if (entry.checksum) parts.push("체크섬 검증");
  if (entry.noteKo) parts.push(entry.noteKo);
  return parts.join(" · ") || "—";
}
