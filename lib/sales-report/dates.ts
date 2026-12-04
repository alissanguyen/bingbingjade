/**
 * Date handling for the Sales & Tax report.
 *
 * Every reporting boundary is a calendar day in America/Los_Angeles — "Q2"
 * means 2026-04-01 00:00 PT through 2026-06-30 23:59:59.999 PT, regardless
 * of where the server runs or whether DST is in effect. Transactions are
 * stored as UTC instants; they are bucketed by converting the boundary days
 * to UTC instants (never by slicing UTC date strings, which would put a
 * 9pm-PT-on-June-30 sale into Q3).
 */

export const REPORT_TZ = "America/Los_Angeles";

const dtf = new Intl.DateTimeFormat("en-US", {
  timeZone: REPORT_TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function partsAt(ms: number) {
  const out: Record<string, number> = {};
  for (const p of dtf.formatToParts(new Date(ms))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return out as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Offset (ms) of America/Los_Angeles from UTC at a given instant: local = utc + offset. */
function tzOffsetMs(ms: number): number {
  const p = partsAt(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function parseYmd(ymd: string): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) throw new Error(`Invalid date (expected YYYY-MM-DD): ${ymd}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** UTC instant (ms) of 00:00:00.000 Pacific on the given calendar day. */
export function startOfDayPacificMs(ymd: string): number {
  const [y, mo, d] = parseYmd(ymd);
  const guess = Date.UTC(y, mo - 1, d, 0, 0, 0);
  let result = guess - tzOffsetMs(guess);
  // Re-evaluate the offset at the candidate instant (handles DST transitions).
  result = guess - tzOffsetMs(result);
  return result;
}

/** UTC instant (ms) of the last millisecond of the given Pacific calendar day. */
export function endOfDayPacificMs(ymd: string): number {
  return startOfDayPacificMs(addDays(ymd, 1)) - 1;
}

export function addDays(ymd: string, days: number): string {
  const [y, mo, d] = parseYmd(ymd);
  const dt = new Date(Date.UTC(y, mo - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** Pacific calendar date (YYYY-MM-DD) of an instant. */
export function pacificYmd(iso: string | number | Date): string {
  const ms = typeof iso === "number" ? iso : new Date(iso).getTime();
  const p = partsAt(ms);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function todayPacific(now: Date = new Date()): string {
  return pacificYmd(now);
}

export type PresetId =
  | "this_month"
  | "last_month"
  | "this_quarter"
  | "last_quarter"
  | "ytd"
  | "previous_year"
  | "all_time";

export interface DateRange {
  from: string | null;
  to: string | null;
}

function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function monthRange(year: number, month: number): DateRange {
  const mm = String(month).padStart(2, "0");
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-${String(lastDayOfMonth(year, month)).padStart(2, "0")}` };
}

export function quarterRange(year: number, q: 1 | 2 | 3 | 4): DateRange {
  const startMonth = (q - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  return {
    from: `${year}-${String(startMonth).padStart(2, "0")}-01`,
    to: `${year}-${String(endMonth).padStart(2, "0")}-${String(lastDayOfMonth(year, endMonth)).padStart(2, "0")}`,
  };
}

export function yearRange(year: number): DateRange {
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

export function presetRange(preset: PresetId, now: Date = new Date()): DateRange {
  const [y, m] = parseYmd(todayPacific(now));
  const q = (Math.floor((m - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  switch (preset) {
    case "this_month":
      return monthRange(y, m);
    case "last_month":
      return m === 1 ? monthRange(y - 1, 12) : monthRange(y, m - 1);
    case "this_quarter":
      return quarterRange(y, q);
    case "last_quarter":
      return q === 1 ? quarterRange(y - 1, 4) : quarterRange(y, (q - 1) as 1 | 2 | 3);
    case "ytd":
      return { from: `${y}-01-01`, to: todayPacific(now) };
    case "previous_year":
      return yearRange(y - 1);
    case "all_time":
      return { from: null, to: null };
  }
}

/**
 * Human period label for filenames: "2026-Q2", "2026-07", "2026",
 * "2026-01-15_to_2026-03-31", or "all-time".
 */
export function periodLabel(range: DateRange): string {
  const { from, to } = range;
  if (!from && !to) return "all-time";
  if (from && to) {
    const [fy, fm, fd] = parseYmd(from);
    const [ty] = parseYmd(to);
    if (fy === ty && fd === 1) {
      const yr = yearRange(fy);
      if (yr.from === from && yr.to === to) return String(fy);
      if ((fm - 1) % 3 === 0) {
        const qr = quarterRange(fy, (Math.floor((fm - 1) / 3) + 1) as 1 | 2 | 3 | 4);
        if (qr.to === to) return `${fy}-Q${Math.floor((fm - 1) / 3) + 1}`;
      }
      const mr = monthRange(fy, fm);
      if (mr.to === to) return `${fy}-${String(fm).padStart(2, "0")}`;
    }
    return `${from}_to_${to}`;
  }
  return from ? `from-${from}` : `through-${to}`;
}

/** True if `iso` falls within [from, to] Pacific calendar days (either bound optional). */
export function inPacificRange(iso: string, from?: string | null, to?: string | null): boolean {
  const ms = new Date(iso).getTime();
  if (from && ms < startOfDayPacificMs(from)) return false;
  if (to && ms > endOfDayPacificMs(to)) return false;
  return true;
}
