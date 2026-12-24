// Tracked 13F manager catalog (P2-1 data module). Adding a manager
// is a data edit here after verifying its CIK against SEC
// submissions (name + 13F presence), as noted below.

// 13F managers — CIKs verified 2026-12-21 against SEC submissions
// (name + 13F presence checked for each). Vanguard split its 13F
// reporting in 2026: Vanguard Group Inc (102909) now files 13F-NT
// and five subsidiaries file 13F-HR, so all five are tracked
// instead (verified 2026-12-22; see DATA-PLAN.md). Rows stored
// under the old CIK stay in the table as history but are excluded
// from current-manager/holder views by the tracked-CIK filter.
export const MANAGERS_13F: { cik: string; labelKo: string }[] = [
  { cik: "1067983", labelKo: "버크셔 해서웨이" },
  { cik: "2100119", labelKo: "뱅가드 캐피털 매니지먼트" },
  { cik: "2100121", labelKo: "뱅가드 포트폴리오 매니지먼트" },
  { cik: "1811242", labelKo: "뱅가드 글로벌 어드바이저스" },
  { cik: "1680208", labelKo: "뱅가드 자산운용" },
  { cik: "933478", labelKo: "뱅가드 피듀셔리 트러스트" },
  { cik: "2012383", labelKo: "블랙록" },
  { cik: "93751", labelKo: "스테이트 스트리트" },
  { cik: "315066", labelKo: "피델리티(FMR)" },
  { cik: "19617", labelKo: "JP모건" },
  { cik: "886982", labelKo: "골드만삭스" },
  { cik: "895421", labelKo: "모건스탠리" },
  { cik: "1350694", labelKo: "브리지워터" },
  { cik: "1037389", labelKo: "르네상스 테크놀로지스" },
  { cik: "1423053", labelKo: "시타델" },
  { cik: "1273087", labelKo: "밀레니엄" },
  { cik: "1603466", labelKo: "포인트72" },
  { cik: "1009207", labelKo: "D.E.쇼" },
  { cik: "1179392", labelKo: "투시그마" },
  { cik: "1697748", labelKo: "ARK 인베스트" },
  { cik: "1422848", labelKo: "캐피털 리서치" },
  { cik: "80255", labelKo: "T.로우 프라이스" },
  { cik: "902219", labelKo: "웰링턴" },
  { cik: "1214717", labelKo: "지오드" },
];
// Constant CIKs only — safe to inline in SQL IN lists.
export const TRACKED_13F_CIKS_SQL = MANAGERS_13F.map((m) => `'${m.cik}'`).join(",");
