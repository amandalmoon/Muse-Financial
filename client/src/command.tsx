// Terminal command line (stage 1 of the personal-terminal goal).
// Only what is actually needed for daily use: type a ticker, an
// indicator code, or a function code (English or Korean) and jump
// straight to that screen. No panel/workspace layout system — the
// shell only remembers the last screen/ticker/indicator (see design.tsx).
//
// Syntax:
//   NVDA            company screen (chart · financials · filings · news)
//   NVDA FA|GP|CN   same company screen (Bloomberg-style function suffix)
//   SPY             markets screen with that ETF selected
//   DGS10           indicator screen (series id, or fred:DGS10)
//   MKT · 시장       function codes below, English or Korean
//   ?               list every function code

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import type { Dashboard } from "./lib";

export type CommandTarget =
  | { kind: "screen"; screen: string }
  | { kind: "company"; ticker: string }
  | { kind: "market"; symbol: string }
  | { kind: "indicator"; id: string };

interface Suggestion {
  key: string;
  code: string;
  label: string;
  hint: string;
  target: CommandTarget;
}

const FUNCTIONS: { codes: string[]; screen: string; label: string }[] = [
  { codes: ["HOME", "NEWS", "메인", "뉴스", "홈"], screen: "home", label: "메인 · 시장 개요와 리드 기사" },
  { codes: ["MKT", "MARKETS", "시장"], screen: "markets", label: "금융시장 분석 (ETF · 업종 · 수익률)" },
  { codes: ["ECON", "IND", "지표"], screen: "indicators", label: "장기 경제지표 탐색" },
  { codes: ["COMP", "기업"], screen: "companies", label: "기업 재무 분석" },
  { codes: ["CAL", "일정"], screen: "calendar", label: "경제 일정" },
  { codes: ["POL", "정치"], screen: "politics", label: "정치 및 정책" },
  { codes: ["RPT", "보고서"], screen: "reports", label: "종합 연구 보고서" },
  { codes: ["REGIME", "국면"], screen: "regimes", label: "역사적 국면 비교" },
  { codes: ["CONNECT", "관계"], screen: "connect", label: "경제 관계 탐색" },
  { codes: ["ARCH", "아카이브", "검색"], screen: "archive", label: "뉴스 검색 · 저장 기사" },
  { codes: ["SRC", "출처", "운영"], screen: "sources", label: "출처 · 설정 · 운영 상태" },
  { codes: ["OPT", "옵션", "파생"], screen: "terminal:derivatives", label: "파생 (옵션) · 블랙–숄즈 · 그릭스 · IV · 페이오프" },
  { codes: ["BOND", "채권", "듀레이션"], screen: "terminal:yield", label: "채권 계산기 · 가격 · 듀레이션 · 볼록성" },
  { codes: ["ALERT", "알림"], screen: "alerts", label: "알림 · 가격 급변 · 중요 뉴스 · 발표 예고" },
  { codes: ["FCST", "예측", "전망"], screen: "forecast", label: "예측 기록·평가 · 사전 고정 · 자동 채점 · 실패 기억" },
  { codes: ["SCR", "스크리너"], screen: "terminal:screener", label: "스크리너 · 상위 500종목 조건 검색" },
  { codes: ["CHART", "차트비교"], screen: "terminal:overlay", label: "차트 비교 · 지수화 · 이동평균 · 낙폭 · 지표 겹치기" },
  { codes: ["PORT", "포트폴리오"], screen: "terminal:portfolio", label: "포트폴리오 · 보유 수량·평단 · 평가손익 · 기여도" },
  { codes: ["YC", "곡선", "신용"], screen: "terminal:yield", label: "수익률 곡선 · 신용 스프레드 백분위" },
  { codes: ["PRAC", "실무", "종목분석"], screen: "terminal:practitioner", label: "종목 실무분석 · 베타 · VaR · TTM 밸류에이션 · 컴프스" },
  { codes: ["FACTOR", "팩터", "시장폭", "브레드스"], screen: "terminal:marketPractitioner", label: "시장 실무분석 · 시장 폭 · 팩터 · 상관 · 선도금리" },
  { codes: ["WS", "WORKSPACE", "워크스페이스", "총수익", "원장"], screen: "roadmap", label: "워크스페이스 · 총수익률 · 거래 원장 · 정책/유동성 · 격리 큐" },
  { codes: ["SECSTREAM", "공시스트림"], screen: "roadmap", label: "SEC 전종목 공시 스트림 (워크스페이스)" },
  { codes: ["QUAR", "격리", "검토큐"], screen: "roadmap", label: "격리·주의 검토 큐 (워크스페이스)" },
];

// Company-screen suffixes. The company screen already holds the chart,
// financials, filings and company news together, so every suffix lands
// on the same screen; accepting them keeps terminal muscle memory.
const COMPANY_SUFFIXES = new Set(["FA", "GP", "CN", "DES", "재무", "차트", "공시"]);

const RECENT_KEY = "fm-recent-commands";

interface RecentCommand {
  raw: string;
  label: string;
  target: CommandTarget;
}

function loadRecent(): RecentCommand[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is RecentCommand =>
        typeof r === "object" && r !== null && "raw" in r && "target" in r,
    ).slice(0, 5);
  } catch {
    return [];
  }
}

export function CommandBar({
  data,
  onTarget,
}: {
  data: Dashboard;
  onTarget: (target: CommandTarget) => void;
}) {
  const [value, setValue] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState("");
  const [recent, setRecent] = useState<RecentCommand[]>(loadRecent);
  const inputRef = useRef<HTMLInputElement>(null);

  // Ticker completion candidates from server search (P1-3): one
  // 50-row page matching the typed token, instead of downloading
  // every listed-equity member when the command line first opens.
  const searchToken = value.trim().split(/\s+/)[0] ?? "";
  const [debouncedToken, setDebouncedToken] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedToken(searchToken), 200);
    return () => clearTimeout(timer);
  }, [searchToken]);
  const coverage = useQuery({
    queryKey: ["financialCoverage", "command", debouncedToken],
    queryFn: () => api.getFinancialCoverage({
      query: debouncedToken, limit: 50, offset: 0, symbol: "",
    }),
    enabled: open && debouncedToken !== "",
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });
  const members = useMemo(() => coverage.data?.members ?? [], [coverage.data]);

  // "/" or Ctrl/Cmd+K focuses the command line from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        el !== null &&
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      } else if (e.key === "/" && !typing) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const suggestions = useMemo<Suggestion[]>(() => {
    const q = value.trim();
    if (q === "?" || q.toUpperCase() === "HELP" || q === "도움말") {
      return FUNCTIONS.map((f) => ({
        key: `fn-${f.screen}`,
        code: f.codes.join(" · "),
        label: f.label,
        hint: "기능",
        target: { kind: "screen", screen: f.screen },
      }));
    }
    if (q === "") return [];
    const upper = q.toUpperCase();
    const first = upper.split(/\s+/)[0] ?? upper;
    const scored: { score: number; s: Suggestion }[] = [];

    for (const f of FUNCTIONS) {
      const hit = f.codes.find((c) => c === upper || c.startsWith(upper) || c === q || c.startsWith(q));
      if (hit) {
        scored.push({
          score: hit === upper || hit === q ? 0 : 3,
          s: {
            key: `fn-${f.screen}`,
            code: f.codes[0] ?? f.screen,
            label: f.label,
            hint: "기능",
            target: { kind: "screen", screen: f.screen },
          },
        });
      }
    }
    for (const m of members) {
      const sym = m.symbol.toUpperCase();
      if (sym === first) {
        scored.push({
          score: 0,
          s: { key: `co-${m.symbol}`, code: m.symbol, label: m.name, hint: "기업", target: { kind: "company", ticker: m.symbol } },
        });
      } else if (sym.startsWith(first) && first.length >= 1 && /^[A-Z.]+$/.test(first)) {
        scored.push({
          score: 2,
          s: { key: `co-${m.symbol}`, code: m.symbol, label: m.name, hint: "기업", target: { kind: "company", ticker: m.symbol } },
        });
      } else if (q.length >= 2 && m.name.toLowerCase().includes(q.toLowerCase())) {
        scored.push({
          score: 4,
          s: { key: `co-${m.symbol}`, code: m.symbol, label: m.name, hint: "기업", target: { kind: "company", ticker: m.symbol } },
        });
      }
    }
    for (const quote of data.quotes) {
      if (quote.symbol.toUpperCase() === first && !members.some((m) => m.symbol === quote.symbol)) {
        scored.push({
          score: 1,
          s: {
            key: `mk-${quote.symbol}`,
            code: quote.symbol,
            label: quote.labelKo,
            hint: "시장",
            target: { kind: "market", symbol: quote.symbol },
          },
        });
      }
    }
    for (const ind of data.indicators) {
      const series = ind.seriesId.toUpperCase();
      if (series === upper || ind.id.toUpperCase() === upper) {
        scored.push({
          score: 0,
          s: { key: `ind-${ind.id}`, code: ind.seriesId, label: ind.titleKo, hint: "지표", target: { kind: "indicator", id: ind.id } },
        });
      } else if (upper.length >= 2 && series.startsWith(upper)) {
        scored.push({
          score: 2,
          s: { key: `ind-${ind.id}`, code: ind.seriesId, label: ind.titleKo, hint: "지표", target: { kind: "indicator", id: ind.id } },
        });
      } else if (q.length >= 2 && ind.titleKo.includes(q)) {
        scored.push({
          score: 4,
          s: { key: `ind-${ind.id}`, code: ind.seriesId, label: ind.titleKo, hint: "지표", target: { kind: "indicator", id: ind.id } },
        });
      }
    }
    const seen = new Set<string>();
    return scored
      .sort((a, b) => a.score - b.score)
      .filter(({ s }) => (seen.has(s.key) ? false : (seen.add(s.key), true)))
      .slice(0, 8)
      .map(({ s }) => s);
  }, [value, members, data.quotes, data.indicators]);

  const run = (target: CommandTarget, raw: string, label: string) => {
    const next = [{ raw, label, target }, ...recent.filter((r) => r.raw !== raw)].slice(0, 5);
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // Recent commands are a convenience; storage failure is not an error.
    }
    setValue("");
    setOpen(false);
    setError("");
    inputRef.current?.blur();
    onTarget(target);
  };

  const submit = () => {
    const raw = value.trim();
    if (raw === "") return;
    const picked = suggestions[active] ?? suggestions[0];
    // "NVDA FA" style: first token is the ticker, suffix is a function.
    const parts = raw.toUpperCase().split(/\s+/);
    if (parts.length >= 2 && COMPANY_SUFFIXES.has(parts[1] ?? "")) {
      const ticker = (parts[0] ?? "").replace("/", ".");
      const member = members.find((m) => m.symbol.toUpperCase() === ticker);
      if (member) {
        run({ kind: "company", ticker: member.symbol }, raw.toUpperCase(), `${member.symbol} ${member.name}`);
        return;
      }
      if (coverage.isPending) {
        setError("구성종목 목록을 불러오는 중입니다. 잠시 후 다시 입력하세요.");
        return;
      }
      setError(`전체 상장종목에서 ${ticker}을(를) 찾지 못했습니다.`);
      return;
    }
    if (picked) {
      run(picked.target, raw, `${picked.code} ${picked.label}`);
      return;
    }
    setError(
      coverage.isPending
        ? "구성종목 목록을 불러오는 중입니다. 잠시 후 다시 입력하세요."
        : `"${raw}"에 맞는 티커·지표·기능 코드가 없습니다. ?를 입력하면 기능 코드 목록을 볼 수 있습니다.`,
    );
  };

  const showRecent = open && value.trim() === "" && recent.length > 0;
  const showList = open && (suggestions.length > 0 || showRecent);

  return (
    <div className="relative z-40 mt-3">
      <div className="flex items-stretch border border-[var(--terminal-border)] bg-[var(--terminal-bg)] text-[var(--terminal-text)]">
        <span aria-hidden="true" className="flex items-center pl-3 font-mono text-sm font-bold text-[var(--terminal-accent)]">
          &gt;
        </span>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setActive(0);
            setError("");
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, suggestions.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Escape") {
              setOpen(false);
              inputRef.current?.blur();
            }
          }}
          aria-label="명령 입력 (티커, 지표 코드, 기능 코드)"
          aria-expanded={showList}
          role="combobox"
          aria-controls="command-suggestions"
          aria-activedescendant={showList && suggestions[active] ? `cmd-${suggestions[active].key}` : undefined}
          placeholder="명령 입력 — NVDA · DGS10 · ?"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent px-2.5 py-2 font-mono text-sm font-semibold placeholder:font-sans placeholder:font-medium placeholder:text-[var(--terminal-dim)] focus:outline-none"
        />
        <span aria-hidden="true" className="hidden items-center pr-3 font-mono text-[11px] text-[var(--terminal-dim)] sm:flex">
          / 또는 Ctrl+K
        </span>
        <button
          type="button"
          aria-label="명령 실행"
          onMouseDown={(e) => e.preventDefault()}
          onClick={submit}
          className="shrink-0 bg-[var(--terminal-accent)] px-4 text-sm font-black text-[var(--on-terminal-accent)]"
        >
          실행
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-1.5 bg-[var(--bad-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--bad)]">
          {error}
        </p>
      )}
      {showList && (
        <ul
          id="command-suggestions"
          role="listbox"
          aria-label="명령 제안"
          className="menu-drop absolute inset-x-0 top-full z-40 border border-[var(--border-strong)] bg-[var(--surface)] shadow-[0_22px_44px_rgba(25,43,50,0.20)]"
        >
          {showRecent &&
            recent.map((r) => (
              <li key={r.raw}>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => run(r.target, r.raw, r.label)}
                  className="flex w-full items-baseline gap-2.5 border-b border-[var(--border)] px-3.5 py-2.5 text-left last:border-b-0 hover:bg-[var(--surface-alt)]"
                  aria-label={`최근 명령 다시 실행: ${r.raw}`}
                >
                  <span className="font-mono text-sm font-bold">{r.raw}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-[var(--dim)]">{r.label}</span>
                  <span className="shrink-0 text-[11px] font-bold text-[var(--accent)]">최근</span>
                </button>
              </li>
            ))}
          {suggestions.map((s, i) => (
            <li key={s.key} id={`cmd-${s.key}`} role="option" aria-selected={i === active}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => run(s.target, value.trim(), `${s.code} ${s.label}`)}
                className={`flex w-full items-baseline gap-2.5 border-b border-[var(--border)] px-3.5 py-2.5 text-left last:border-b-0 ${
                  i === active ? "bg-[var(--surface-alt)] shadow-[inset_3px_0_0_var(--bronze)]" : ""
                }`}
                aria-label={`${s.code} ${s.label} 열기`}
              >
                <span className="shrink-0 font-mono text-sm font-bold">{s.code}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-[var(--dim)]">{s.label}</span>
                <span className="shrink-0 text-[11px] font-bold text-[var(--accent)]">{s.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
