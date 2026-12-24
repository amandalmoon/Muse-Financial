// NYSE/KST market-calendar helpers (P2-1 split from actions.ts).
// Pure date logic: trading days, holidays, early closes, next open.


export function easternToUtcIso(date: string, timeEt: string | null | undefined): string | null {
  if (!timeEt || !/^\d{2}:\d{2}$/.test(timeEt)) return null;
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const [hh = 0, mm = 0] = timeEt.split(":").map(Number);
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
    guess += Date.UTC(y, m - 1, d, hh, mm) - asUtc;
  }
  return new Date(guess).toISOString();
}
export function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
    weekday: weekdayMap[get("weekday")] ?? 0,
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
  };
}
export function dateStrOf(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
export function addDays(dateStr: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dateStrOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}
export function weekdayOf(dateStr: string): number {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
export function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  let date = dateStrOf(year, month, 1);
  while (weekdayOf(date) !== weekday) date = addDays(date, 1);
  return addDays(date, (n - 1) * 7);
}
export function lastWeekday(year: number, month: number, weekday: number): string {
  let date = dateStrOf(year, month + 1, 1);
  date = addDays(date, -1);
  while (weekdayOf(date) !== weekday) date = addDays(date, -1);
  return date;
}
export function observedHoliday(dateStr: string): string {
  const wd = weekdayOf(dateStr);
  if (wd === 6) return addDays(dateStr, -1);
  if (wd === 0) return addDays(dateStr, 1);
  return dateStr;
}
export function goodFriday(year: number): string {
  // Computus for Easter Sunday, minus two days.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return addDays(dateStrOf(year, month, day), -2);
}
export function nyseHolidays(year: number): Set<string> {
  return new Set([
    observedHoliday(dateStrOf(year, 1, 1)),
    nthWeekday(year, 1, 1, 3), // MLK Day
    nthWeekday(year, 2, 1, 3), // Presidents Day
    goodFriday(year),
    lastWeekday(year, 5, 1), // Memorial Day
    observedHoliday(dateStrOf(year, 6, 19)), // Juneteenth
    observedHoliday(dateStrOf(year, 7, 4)),
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    observedHoliday(dateStrOf(year, 12, 25)),
    observedHoliday(dateStrOf(year + 1, 1, 1)), // may fall on Dec 31
  ]);
}
export function isTradingDay(dateStr: string): boolean {
  const wd = weekdayOf(dateStr);
  if (wd === 0 || wd === 6) return false;
  const year = Number(dateStr.slice(0, 4));
  return !nyseHolidays(year).has(dateStr);
}
export function earlyCloseMinutes(dateStr: string): number {
  if (!isTradingDay(dateStr)) return 16 * 60;
  const year = Number(dateStr.slice(0, 4));
  const dayAfterThanksgiving = addDays(nthWeekday(year, 11, 4, 4), 1);
  if (dateStr === dateStrOf(year, 7, 3) || dateStr === dayAfterThanksgiving || dateStr === dateStrOf(year, 12, 24)) {
    return 13 * 60;
  }
  return 16 * 60;
}
export interface MarketState {
  etDate: string; etMinutes: number; weekday: number; tradingDay: boolean;
  open: boolean; closeMinutes: number; phase: string; labelKo: string;
}
export function marketState(now = new Date()): MarketState {
  const et = zonedParts(now, "America/New_York");
  const tradingDay = isTradingDay(et.dateStr);
  const closeMinutes = earlyCloseMinutes(et.dateStr);
  const open = tradingDay && et.minutes >= 9 * 60 + 30 && et.minutes < closeMinutes;
  const phase = open ? "open"
    : et.weekday === 0 || et.weekday === 6 ? "weekend"
    : !tradingDay ? "holiday"
    : et.minutes < 9 * 60 + 30 ? "pre" : "post";
  const labelKo = open
    ? `정규장 중 (동부 ${String(Math.floor(et.minutes / 60)).padStart(2, "0")}:${String(et.minutes % 60).padStart(2, "0")}, 마감 ${closeMinutes === 13 * 60 ? "13:00 조기 폐장" : "16:00"})`
    : phase === "weekend" ? "주말 휴장"
    : phase === "holiday" ? "미국 공휴일 휴장"
    : phase === "pre" ? "개장 전" : "장 마감 후";
  return { etDate: et.dateStr, etMinutes: et.minutes, weekday: et.weekday, tradingDay, open, closeMinutes, phase, labelKo };
}
export function nextTradingOpenIso(now = new Date()): string | null {
  const et = zonedParts(now, "America/New_York");
  let date = et.dateStr;
  if (!(isTradingDay(date) && et.minutes < 9 * 60 + 30)) date = addDays(date, 1);
  for (let i = 0; i < 10 && !isTradingDay(date); i += 1) date = addDays(date, 1);
  return easternToUtcIso(date, "09:30");
}
export function nextSunday18KstIso(now = new Date()): string {
  const kst = zonedParts(now, "Asia/Seoul");
  let date = kst.dateStr;
  if (!(kst.weekday === 0 && kst.minutes < 18 * 60)) {
    do { date = addDays(date, 1); } while (weekdayOf(date) !== 0);
  }
  // 18:00 KST = 09:00 UTC same day.
  return `${date}T09:00:00.000Z`;
}

