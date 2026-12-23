/**
 * Birthday reward rules (Phase 2.1) — pure and browser-safe.
 *
 * Calendar days are counted in the business timezone, America/Los_Angeles.
 *
 * Correction window
 *   A customer may correct their birthday for 24 hours after FIRST giving it
 *   (customer_settings.birthday_first_provided_at). Edits never extend it.
 *   After that, or as soon as any birthday reward has been issued, it is
 *   locked; only an admin can change it. Customers can never remove it.
 *
 * Eligibility (one reward per customer per reward year)
 *   - reward year = the calendar year of the birthday occurrence;
 *   - the birthday as it stands must have been saved at least 10 calendar
 *     days before that occurrence (birthday_updated_at — so a correction
 *     restarts the count). Exactly 10 days qualifies. A grandfathered
 *     birthday (saved before these rules, date unknown) is exempt, and an
 *     admin can waive the rule for one year;
 *   - no reward already recorded for that year (customer_birthday_rewards),
 *     whatever happened to that reward's coupon;
 *   - not suspended by an admin.
 *
 * Leap years: a February 29 birthday is celebrated on February 28 in a
 * non-leap year (the notice period and issuance date follow that date).
 *
 * Issuance: the coupon is issued 7 days before the occurrence (or on the
 * first daily run after that, up to the birthday itself), $20 off with no
 * minimum, valid 30 days from issuance.
 */

export const BUSINESS_TIMEZONE = "America/Los_Angeles";
export const CORRECTION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const NOTICE_DAYS = 10;
export const ISSUE_LEAD_DAYS = 7;
export const REWARD_VALID_DAYS = 30;
export const BIRTHDAY_REWARD_USD = 20;

export type CalendarDate = { year: number; month: number; day: number };

/** The calendar date of an instant in the business timezone. */
export function businessDate(at: Date): CalendarDate {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: BUSINESS_TIMEZONE, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

/** Days since the epoch for a calendar date (timezone-free arithmetic). */
export function dayNumber(d: CalendarDate): number {
  return Math.floor(Date.UTC(d.year, d.month - 1, d.day) / 86_400_000);
}

export function fromDayNumber(n: number): CalendarDate {
  const d = new Date(n * 86_400_000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The date the birthday is celebrated in a given year (Feb 29 → Feb 28 in non-leap years). */
export function occurrenceIn(year: number, month: number, day: number): CalendarDate {
  if (month === 2 && day === 29 && !isLeapYear(year)) return { year, month: 2, day: 28 };
  return { year, month, day };
}

export function isoDate(d: CalendarDate): string {
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

/** The next occurrence on or after today (business timezone). */
export function nextOccurrence(month: number, day: number, now: Date): CalendarDate {
  const today = businessDate(now);
  const thisYear = occurrenceIn(today.year, month, day);
  return dayNumber(thisYear) >= dayNumber(today) ? thisYear : occurrenceIn(today.year + 1, month, day);
}

// ── Lock ────────────────────────────────────────────────────────────────────

export type BirthdayLockInput = {
  birth_month: number | null;
  birth_day: number | null;
  birthday_first_provided_at: string | null;
  birthday_locked_at: string | null;
};

export type BirthdayLockState =
  | { status: "none" }
  | { status: "open"; windowEndsAt: string }
  | { status: "locked"; lockedAt: string };

/**
 * Whether the customer may still edit their birthday. The database enforces
 * the same rule (customer_save_birthday); this drives the page.
 */
export function birthdayLockState(s: BirthdayLockInput, now: Date, hasAnyReward: boolean): BirthdayLockState {
  if (s.birth_month == null || s.birth_day == null) return { status: "none" };
  if (s.birthday_locked_at) return { status: "locked", lockedAt: s.birthday_locked_at };
  if (hasAnyReward) return { status: "locked", lockedAt: now.toISOString() };
  if (!s.birthday_first_provided_at) return { status: "locked", lockedAt: now.toISOString() };
  const ends = new Date(s.birthday_first_provided_at).getTime() + CORRECTION_WINDOW_MS;
  if (now.getTime() >= ends) return { status: "locked", lockedAt: new Date(ends).toISOString() };
  return { status: "open", windowEndsAt: new Date(ends).toISOString() };
}

// ── Eligibility ─────────────────────────────────────────────────────────────

export type BirthdayRewardInput = {
  birth_month: number | null;
  birth_day: number | null;
  birthday_updated_at: string | null;
  birthday_notice_grandfathered: boolean;
  birthday_rewards_suspended_at: string | null;
  birthday_notice_override_year: number | null;
};

export type IneligibleReason = "no_birthday" | "suspended" | "already_issued" | "registered_too_late";
export type EligibilityBasis = "notice_met" | "grandfathered" | "admin_override";

export type BirthdayRewardDecision = {
  /** The occurrence this decision is about. */
  occurrence: CalendarDate;
  rewardYear: number;
  /** First business day the automatic job issues it (occurrence − 7 days). */
  issueOn: CalendarDate;
} & ({ eligible: true; basis: EligibilityBasis } | { eligible: false; reason: IneligibleReason });

/** Days from the birthday's last save to the occurrence, in business-timezone calendar days. */
export function noticeDays(updatedAt: string, occurrence: CalendarDate): number {
  return dayNumber(occurrence) - dayNumber(businessDate(new Date(updatedAt)));
}

/** Eligibility for one specific occurrence. */
export function evaluateOccurrence(s: BirthdayRewardInput, occurrence: CalendarDate, issuedYears: ReadonlySet<number>): BirthdayRewardDecision {
  const base = { occurrence, rewardYear: occurrence.year, issueOn: fromDayNumber(dayNumber(occurrence) - ISSUE_LEAD_DAYS) };
  if (s.birth_month == null || s.birth_day == null) return { ...base, eligible: false, reason: "no_birthday" };
  if (issuedYears.has(occurrence.year)) return { ...base, eligible: false, reason: "already_issued" };
  if (s.birthday_rewards_suspended_at) return { ...base, eligible: false, reason: "suspended" };
  if (s.birthday_notice_grandfathered) return { ...base, eligible: true, basis: "grandfathered" };
  if (s.birthday_updated_at && noticeDays(s.birthday_updated_at, occurrence) >= NOTICE_DAYS) return { ...base, eligible: true, basis: "notice_met" };
  if (s.birthday_notice_override_year === occurrence.year) return { ...base, eligible: true, basis: "admin_override" };
  return { ...base, eligible: false, reason: "registered_too_late" };
}

/** Eligibility for the next occurrence on or after today. */
export function evaluateNext(s: BirthdayRewardInput, now: Date, issuedYears: ReadonlySet<number>): BirthdayRewardDecision | null {
  if (s.birth_month == null || s.birth_day == null) return null;
  return evaluateOccurrence(s, nextOccurrence(s.birth_month, s.birth_day, now), issuedYears);
}

/**
 * What the automatic daily job should do today: issue for an occurrence
 * between today and today + 7 days (inclusive) that is eligible.
 */
export function automaticIssueDue(s: BirthdayRewardInput, now: Date, issuedYears: ReadonlySet<number>): BirthdayRewardDecision | null {
  const d = evaluateNext(s, now, issuedYears);
  if (!d || !d.eligible) return null;
  const today = dayNumber(businessDate(now));
  return today >= dayNumber(d.issueOn) && today <= dayNumber(d.occurrence) ? d : null;
}

/**
 * The occurrence an admin's manual issuance applies to: this year's if it
 * fell within the last 30 days and has no reward yet, otherwise the next.
 */
export function adminTargetOccurrence(month: number, day: number, now: Date, issuedYears: ReadonlySet<number>): CalendarDate {
  const today = businessDate(now);
  const thisYear = occurrenceIn(today.year, month, day);
  const daysSince = dayNumber(today) - dayNumber(thisYear);
  if (daysSince > 0 && daysSince <= REWARD_VALID_DAYS && !issuedYears.has(today.year)) return thisYear;
  return nextOccurrence(month, day, now);
}

/** The next occurrence that could still earn a reward (for admin display). */
export function nextEligibleOccurrence(s: BirthdayRewardInput, now: Date, issuedYears: ReadonlySet<number>): CalendarDate | null {
  if (s.birth_month == null || s.birth_day == null || s.birthday_rewards_suspended_at) return null;
  let occ = nextOccurrence(s.birth_month, s.birth_day, now);
  for (let i = 0; i < 3; i++) {
    const d = evaluateOccurrence(s, occ, issuedYears);
    if (d.eligible) return occ;
    // A later year is judged on the same saved date, which is then long past.
    occ = occurrenceIn(occ.year + 1, s.birth_month, s.birth_day);
  }
  return occ;
}

export const INELIGIBLE_LABEL: Record<IneligibleReason, string> = {
  no_birthday: "No birthday saved",
  suspended: "Birthday rewards suspended by an admin",
  already_issued: "Already received this year's birthday reward",
  registered_too_late: "Birthday saved fewer than 10 days before the birthday",
};

export const BASIS_LABEL: Record<EligibilityBasis | "backfill", string> = {
  notice_met: "Saved at least 10 days ahead",
  grandfathered: "Saved before these rules (grandfathered)",
  admin_override: "10-day rule waived by an admin",
  backfill: "Recorded from an earlier coupon",
};

/** A short, unambiguous coupon code: BDAY-XXXXXX. */
export function birthdayCouponCode(random: (n: number) => Uint8Array): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = random(6);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `BDAY-${out}`;
}
