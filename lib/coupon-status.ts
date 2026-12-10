/**
 * Effective coupon status — the single source of truth for whether a
 * coupon_campaigns row is usable right now, and for what admins see.
 *
 * Pure (no DB, no server-only imports) so the admin UI, API routes, checkout
 * validation, email eligibility and the cron job all compute the same answer.
 *
 * The stored `active` flag is only the admin's manual on/off switch. It is
 * never the whole story: a coupon whose ends_at has passed is Expired even if
 * `active` is still true, and expiry is checked against the clock on every
 * call — nothing depends on a job flipping a flag.
 *
 * Dates: an admin-chosen expiration is a calendar day in the business timezone
 * and is stored as the last millisecond of that day (see endOfBusinessDay).
 * Existing exact timestamps (e.g. "90 days after creation") are compared as-is.
 */

import {
  REPORT_TZ,
  addDays,
  endOfDayPacificMs,
  pacificYmd,
} from "./sales-report/dates";

export const COUPON_TZ = REPORT_TZ; // America/Los_Angeles
export const EXPIRING_SOON_DAYS = 7;
export const EXTENSION_PRESETS_DAYS = [7, 14, 30, 60, 90] as const;

export type CouponEffectiveStatus = "active" | "expired" | "redeemed" | "inactive" | "scheduled";

export const COUPON_STATUS_LABEL: Record<CouponEffectiveStatus, string> = {
  active: "Active",
  expired: "Expired",
  redeemed: "Redeemed",
  inactive: "Inactive",
  scheduled: "Scheduled",
};

/** The fields the status depends on. `redemption_count` excludes cancelled redemptions. */
export type CouponStatusInput = {
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  max_total_redemptions: number | null;
  redemption_count: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

export function isPastExpiry(endsAt: string | null, now: Date = new Date()): boolean {
  const end = ms(endsAt);
  return end != null && end < now.getTime();
}

export function hasRemainingRedemptions(c: Pick<CouponStatusInput, "max_total_redemptions" | "redemption_count">): boolean {
  return c.max_total_redemptions == null || c.redemption_count < c.max_total_redemptions;
}

/**
 * Overlapping conditions resolve in this order (first match wins):
 *   1. Redeemed  — usage limit reached. It was used; that is the most useful
 *                  fact, and nothing short of raising the limit makes it usable.
 *   2. Inactive  — an admin switched it off. Manual deactivation always wins
 *                  over dates, so extending an expired-and-disabled coupon
 *                  does not silently turn it back on.
 *   3. Expired   — ends_at has passed.
 *   4. Scheduled — starts_at is in the future.
 *   5. Active
 * No expiration date (ends_at null) never expires.
 */
export function getCouponEffectiveStatus(c: CouponStatusInput, now: Date = new Date()): CouponEffectiveStatus {
  if (!hasRemainingRedemptions(c)) return "redeemed";
  if (!c.active) return "inactive";
  if (isPastExpiry(c.ends_at, now)) return "expired";
  const start = ms(c.starts_at);
  if (start != null && start > now.getTime()) return "scheduled";
  return "active";
}

export function isCouponRedeemable(c: CouponStatusInput, now: Date = new Date()): boolean {
  return getCouponEffectiveStatus(c, now) === "active";
}

/** Redeemable now and expiring within EXPIRING_SOON_DAYS. */
export function isExpiringSoon(c: CouponStatusInput, now: Date = new Date()): boolean {
  if (!isCouponRedeemable(c, now)) return false;
  const end = ms(c.ends_at);
  return end != null && end - now.getTime() <= EXPIRING_SOON_DAYS * DAY_MS;
}

// ── Dates ──────────────────────────────────────────────────────────────────────

/** "December 11, 2026" in the business timezone — used by admin UI and emails alike. */
export function formatCouponDate(iso: string | Date): string {
  return new Date(iso).toLocaleDateString("en-US", {
    timeZone: COUPON_TZ,
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

/** "Dec 11, 2026" in the business timezone. */
export function formatCouponDateShort(iso: string | Date): string {
  return new Date(iso).toLocaleDateString("en-US", {
    timeZone: COUPON_TZ,
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** Whole business-timezone calendar days from today to the expiry day (negative = past). */
export function calendarDaysUntil(endsAt: string, now: Date = new Date()): number {
  const a = Date.parse(`${pacificYmd(now)}T00:00:00Z`);
  const b = Date.parse(`${pacificYmd(endsAt)}T00:00:00Z`);
  return Math.round((b - a) / DAY_MS);
}

/** "Expires today" · "Expires tomorrow" · "Expires in 5 days" · "Expired yesterday" · "Expired 147 days ago". */
export function describeExpiry(endsAt: string | null, now: Date = new Date()): string {
  if (!endsAt) return "No expiration date";
  const days = calendarDaysUntil(endsAt, now);
  if (isPastExpiry(endsAt, now)) {
    if (days >= 0) return "Expired today";
    if (days === -1) return "Expired yesterday";
    return `Expired ${-days} days ago`;
  }
  if (days <= 0) return "Expires today";
  if (days === 1) return "Expires tomorrow";
  return `Expires in ${days} days`;
}

/** ISO instant of the last millisecond of a business-timezone calendar day (YYYY-MM-DD). */
export function endOfBusinessDay(ymd: string): string {
  return new Date(endOfDayPacificMs(ymd)).toISOString();
}

/** Business-timezone calendar day (YYYY-MM-DD) of an instant — for date inputs. */
export function businessYmd(iso: string | Date): string {
  return pacificYmd(iso);
}

/**
 * New expiration for an "extend by N days" shortcut, valid through the end of
 * the resulting business day. Expired (or undated) coupons extend from today;
 * unexpired ones extend from their current expiration day.
 */
export function computeExtendedExpiry(endsAt: string | null, days: number, now: Date = new Date()): string {
  const base = endsAt && !isPastExpiry(endsAt, now) ? pacificYmd(endsAt) : pacificYmd(now);
  return endOfBusinessDay(addDays(base, days));
}

// ── Email eligibility ──────────────────────────────────────────────────────────

export type CouponEmailType = "initial" | "reminder" | "expiring_soon";

export const COUPON_EMAIL_TYPE_LABEL: Record<CouponEmailType, string> = {
  initial: "Initial email",
  reminder: "Reminder",
  expiring_soon: "Expiring soon",
};

export type CouponEmailEligibility = {
  allowed: boolean;
  /** Why sending is blocked (shown in the modal; returned by the API). */
  reason?: string;
  /** Non-blocking caution to show before sending. */
  warning?: string;
  /** Calendar days until expiry when the coupon has one. */
  daysRemaining?: number;
};

function blockedReason(status: CouponEffectiveStatus, c: CouponStatusInput): string {
  switch (status) {
    case "expired":
      return `This coupon expired on ${formatCouponDate(c.ends_at!)}. Extend its expiration date before sending another email.`;
    case "redeemed":
      return "This coupon has been fully redeemed, so there is nothing left for the customer to use.";
    case "inactive":
      return "This coupon is inactive. Activate it before sending promotional emails.";
    case "scheduled":
      return `This coupon isn't valid until ${formatCouponDate(c.starts_at!)}. Emails can be sent once it starts.`;
    default:
      return "This coupon can't be emailed right now.";
  }
}

/**
 * Whether an email of `type` may be sent for this coupon right now.
 * Every type requires the coupon to be currently redeemable (which already
 * implies active + remaining redemptions); expiring-soon additionally needs a
 * future expiration date. Previews are always allowed and never call this to
 * gate — they are read-only.
 */
export function getCouponEmailEligibility(
  c: CouponStatusInput,
  type: CouponEmailType,
  now: Date = new Date(),
): CouponEmailEligibility {
  const status = getCouponEffectiveStatus(c, now);
  const daysRemaining = c.ends_at ? calendarDaysUntil(c.ends_at, now) : undefined;

  if (status !== "active") return { allowed: false, reason: blockedReason(status, c), daysRemaining };

  if (type === "expiring_soon") {
    if (!c.ends_at) {
      return {
        allowed: false,
        reason: "This coupon has no expiration date, so an expiring-soon email would be misleading.",
      };
    }
    const soon = isExpiringSoon(c, now);
    return {
      allowed: true,
      daysRemaining,
      ...(soon
        ? {}
        : {
            warning: `This coupon doesn't expire for ${daysRemaining} days (${formatCouponDate(c.ends_at)}). An "expires soon" email may read as pushy.`,
          }),
    };
  }

  return { allowed: true, daysRemaining };
}

// ── Filters ────────────────────────────────────────────────────────────────────

export type CouponFilter = "all" | "active" | "expiring_soon" | "expired" | "redeemed" | "inactive" | "scheduled";

export const COUPON_FILTERS: { id: CouponFilter; label: string }[] = [
  { id: "all", label: "All coupons" },
  { id: "active", label: "Active" },
  { id: "expiring_soon", label: "Expiring soon" },
  { id: "expired", label: "Expired" },
  { id: "redeemed", label: "Redeemed" },
  { id: "inactive", label: "Inactive" },
  { id: "scheduled", label: "Scheduled" },
];

export function matchesCouponFilter(c: CouponStatusInput, filter: CouponFilter, now: Date = new Date()): boolean {
  if (filter === "all") return true;
  if (filter === "expiring_soon") return isExpiringSoon(c, now);
  return getCouponEffectiveStatus(c, now) === filter;
}
