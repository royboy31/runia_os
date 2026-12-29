// Dates and time zones. Everything is stored in UTC (ISO-8601); months, days and "tomorrow"
// are counted in Brussels time, because that is where Runia and its clients work.

export const TZ = "Europe/Brussels";

/** Time zones a setter can pick when confirming a meeting. */
export const MEETING_TIMEZONES = ["Europe/Brussels", "Europe/Paris", "Europe/Luxembourg", "Europe/Zurich", "Europe/London", "America/Montreal"];

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Offset of a time zone from UTC at a given instant, in milliseconds. */
function tzOffsetMs(utcMs: number, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(utcMs))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** "2026-12-15" + "14:30" in Europe/Brussels -> "2026-12-15T13:30:00.000Z". Throws on bad input. */
export function zonedToUtc(date: string, time: string, tz: string = TZ): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) throw new Error("Date ou heure invalide.");
  const guess = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2]);
  // A day or an hour that does not exist (31 February, 25:99) would silently roll over to another day: refuse it.
  if (new Date(guess).toISOString().slice(0, 16) !== `${date}T${time}`) throw new Error("Date ou heure invalide.");
  let utc = guess - tzOffsetMs(guess, tz);
  utc = guess - tzOffsetMs(utc, tz); // second pass handles DST changes
  return new Date(utc).toISOString();
}

/** The local calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function localDate(iso: string | Date, tz: string = TZ): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

export interface Range {
  from: string; // inclusive, UTC ISO
  to: string; // exclusive, UTC ISO
}

/** "2026-12" -> the UTC instants of 1 Dec 00:00 and 1 Jan 00:00 Brussels time. */
export function monthRange(ym: string): Range {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) throw new Error("Mois invalide.");
  const y = +m[1];
  const mo = +m[2];
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  return { from: zonedToUtc(`${ym}-01`, "00:00"), to: zonedToUtc(`${next}-01`, "00:00") };
}

/** Whole local days, from date1 to date2 included (YYYY-MM-DD). */
export function daysRange(fromDate: string, toDate: string): Range {
  return { from: zonedToUtc(fromDate, "00:00"), to: zonedToUtc(addDays(toDate, 1), "00:00") };
}

/**
 * A period typed by the user: two dates (YYYY-MM-DD), both days included, in Brussels time. null when a date is
 * missing or invalid. Dates in the wrong order are swapped; the period is cut to 366 days.
 */
export function customRange(fromDate: string | null | undefined, toDate: string | null | undefined): (Range & { fromDate: string; toDate: string }) | null {
  const ok = (d: string | null | undefined): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(new Date(`${d}T12:00:00Z`).getTime()) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
  if (!ok(fromDate) || !ok(toDate)) return null;
  const [a, b] = [fromDate, toDate].sort();
  const end = b > addDays(a, 365) ? addDays(a, 365) : b;
  return { ...daysRange(a, end), fromDate: a, toDate: end };
}

/** "2026-12-01", "2026-12-15" -> "du 01/12/2026 au 15/12/2026" */
export const frPeriod = (fromDate: string, toDate: string) => {
  const fr = (d: string) => d.split("-").reverse().join("/");
  return fromDate === toDate ? `le ${fr(fromDate)}` : `du ${fr(fromDate)} au ${fr(toDate)}`;
};

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const currentMonth = (now: Date = new Date()): string => localDate(now).slice(0, 7);

/** The last n months, newest first: ["2026-12", "2026-11", ...]. */
export function lastMonths(n: number, now: Date = new Date()): string[] {
  const [y, m] = currentMonth(now).split("-").map(Number);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const total = y * 12 + (m - 1) - i;
    out.push(`${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`);
  }
  return out;
}

/** Today, this week (Monday start) or this month, in Brussels time. */
export function periodRange(period: "day" | "week" | "month", now: Date = new Date()): Range {
  const today = localDate(now);
  if (period === "day") return daysRange(today, today);
  if (period === "month") return monthRange(today.slice(0, 7));
  const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(today, -weekday);
  return daysRange(monday, addDays(monday, 6));
}

/** Month grid for a calendar: whole weeks, Monday first, as YYYY-MM-DD (days of the next/previous month included). */
export function calendarWeeks(ym: string): string[][] {
  if (!/^\d{4}-\d{2}$/.test(ym)) throw new Error("Mois invalide.");
  const first = `${ym}-01`;
  const start = addDays(first, -((new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7));
  const weeks: string[][] = [];
  for (let d = start; weeks.length === 0 || d.slice(0, 7) <= ym; ) {
    const week: string[] = [];
    for (let i = 0; i < 7; i++, d = addDays(d, 1)) week.push(d);
    weeks.push(week);
  }
  return weeks;
}

/** "2026-12", +1 -> "2027-01" */
export function addMonths(ym: string, n: number): string {
  const [y, m] = ym.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

export function tomorrowRange(now: Date = new Date()): Range & { date: string } {
  const date = addDays(localDate(now), 1);
  return { ...daysRange(date, date), date };
}

const MONTHS_FR = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

/** "2026-12" -> "décembre 2026" */
export function frMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return `${MONTHS_FR[m - 1]} ${y}`;
}

/** "2026-12-15T13:30:00Z" -> "15 déc. 2026, 14:30" in the given zone. */
export function frDateTime(iso: string | null | undefined, tz: string = TZ): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("fr-BE", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: tz });
}

export function frTime(iso: string, tz: string = TZ): string {
  return new Date(iso).toLocaleTimeString("fr-BE", { hour: "2-digit", minute: "2-digit", timeZone: tz });
}

/** 3725 -> "1 h 02" ; 125 -> "2 min" */
export function frDuration(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
}
