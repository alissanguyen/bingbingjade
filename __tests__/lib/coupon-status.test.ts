/**
 * Pure effective-status rules (lib/coupon-status.ts). No DB.
 */
import { describe, it, expect } from "vitest";
import {
  calendarDaysUntil,
  computeExtendedExpiry,
  describeExpiry,
  endOfBusinessDay,
  formatCouponDate,
  getCouponEffectiveStatus,
  getCouponEmailEligibility,
  isCouponRedeemable,
  isExpiringSoon,
  matchesCouponFilter,
  type CouponStatusInput,
} from "@/lib/coupon-status";

// Wed Dec 9 2026, 10:00 PT
const NOW = new Date("2026-12-09T18:00:00.000Z");

function coupon(over: Partial<CouponStatusInput> = {}): CouponStatusInput {
  return { active: true, starts_at: null, ends_at: "2027-03-03T11:58:00.000Z", max_total_redemptions: 1, redemption_count: 0, ...over };
}

describe("getCouponEffectiveStatus", () => {
  it("an enabled coupon with a past expiration date is Expired (active flag alone is not enough)", () => {
    const c = coupon({ active: true, ends_at: "2026-07-15T09:31:00.000Z" });
    expect(getCouponEffectiveStatus(c, NOW)).toBe("expired");
    expect(isCouponRedeemable(c, NOW)).toBe(false);
  });

  it("is Active when enabled, in its window and has redemptions left", () => {
    expect(getCouponEffectiveStatus(coupon(), NOW)).toBe("active");
  });

  it("coupons without an expiration date never expire", () => {
    const c = coupon({ ends_at: null });
    expect(getCouponEffectiveStatus(c, new Date("2099-01-01T00:00:00Z"))).toBe("active");
  });

  it("fully redeemed coupons are Redeemed and not redeemable", () => {
    const c = coupon({ redemption_count: 1, max_total_redemptions: 1 });
    expect(getCouponEffectiveStatus(c, NOW)).toBe("redeemed");
    expect(isCouponRedeemable(c, NOW)).toBe(false);
  });

  it("unlimited coupons (no max_total_redemptions) are never Redeemed", () => {
    expect(getCouponEffectiveStatus(coupon({ max_total_redemptions: null, redemption_count: 500 }), NOW)).toBe("active");
  });

  it("manually disabled coupons are Inactive", () => {
    expect(getCouponEffectiveStatus(coupon({ active: false }), NOW)).toBe("inactive");
  });

  it("future start date is Scheduled", () => {
    expect(getCouponEffectiveStatus(coupon({ starts_at: "2026-12-20T00:00:00Z" }), NOW)).toBe("scheduled");
  });

  it("resolves overlaps consistently: redeemed > inactive > expired > scheduled", () => {
    expect(getCouponEffectiveStatus(coupon({ active: false, ends_at: "2026-01-01T00:00:00Z", redemption_count: 1 }), NOW)).toBe("redeemed");
    expect(getCouponEffectiveStatus(coupon({ active: false, ends_at: "2026-01-01T00:00:00Z" }), NOW)).toBe("inactive");
    expect(getCouponEffectiveStatus(coupon({ starts_at: "2026-01-01T00:00:00Z", ends_at: "2026-02-01T00:00:00Z" }), NOW)).toBe("expired");
  });

  it("expiry is evaluated against the clock at call time (no job needed)", () => {
    const c = coupon({ ends_at: "2026-12-11T19:56:00.000Z" });
    expect(getCouponEffectiveStatus(c, new Date("2026-12-11T19:55:59.000Z"))).toBe("active");
    expect(getCouponEffectiveStatus(c, new Date("2026-12-11T19:56:00.001Z"))).toBe("expired");
  });
});

describe("dates (business timezone America/Los_Angeles)", () => {
  it("a date-only expiration is valid through the end of that Pacific day", () => {
    const end = endOfBusinessDay("2026-12-11");
    expect(end).toBe("2026-12-12T07:59:59.999Z"); // PST = UTC-8
    const c = coupon({ ends_at: end });
    expect(getCouponEffectiveStatus(c, new Date("2026-12-11T23:59:00-08:00"))).toBe("active");
    expect(getCouponEffectiveStatus(c, new Date("2026-12-12T00:00:00-08:00"))).toBe("expired");
  });

  it("handles daylight saving time (PDT = UTC-7)", () => {
    expect(endOfBusinessDay("2026-07-15")).toBe("2026-07-16T06:59:59.999Z");
  });

  it("formats in Pacific time so an end-of-day timestamp shows its own date, not the next UTC day", () => {
    expect(formatCouponDate("2026-12-12T07:59:59.999Z")).toBe("December 11, 2026");
  });

  it("describes relative expiry", () => {
    expect(describeExpiry("2026-12-11T19:56:00.000Z", NOW)).toBe("Expires in 2 days");
    expect(describeExpiry("2026-12-09T23:00:00.000Z", NOW)).toBe("Expires today");
    expect(describeExpiry("2026-12-10T20:00:00.000Z", NOW)).toBe("Expires tomorrow");
    expect(describeExpiry("2026-07-15T09:31:00.000Z", NOW)).toBe("Expired 147 days ago");
    expect(describeExpiry(null, NOW)).toBe("No expiration date");
  });

  it("counts calendar days, not 24h blocks", () => {
    expect(calendarDaysUntil("2026-12-10T08:30:00.000Z", NOW)).toBe(1); // Dec 10 00:30 PT
  });
});

describe("computeExtendedExpiry", () => {
  it("extends an EXPIRED coupon from today", () => {
    const next = computeExtendedExpiry("2026-07-15T09:31:00.000Z", 30, NOW);
    expect(next).toBe(endOfBusinessDay("2027-01-08"));
  });

  it("extends an UNEXPIRED coupon from its current expiration", () => {
    const next = computeExtendedExpiry("2026-12-11T19:56:00.000Z", 7, NOW);
    expect(next).toBe(endOfBusinessDay("2026-12-18"));
  });

  it("supports every preset", () => {
    for (const d of [7, 14, 30, 60, 90]) {
      expect(new Date(computeExtendedExpiry("2026-12-11T19:56:00.000Z", d, NOW)).getTime())
        .toBeGreaterThan(new Date("2026-12-11T19:56:00.000Z").getTime());
    }
  });
});

describe("getCouponEmailEligibility", () => {
  it("expired coupons can't receive any promotional email, with a clear reason", () => {
    const c = coupon({ ends_at: "2026-07-15T09:31:00.000Z" });
    for (const t of ["initial", "reminder", "expiring_soon"] as const) {
      const e = getCouponEmailEligibility(c, t, NOW);
      expect(e.allowed).toBe(false);
      expect(e.reason).toBe("This coupon expired on July 15, 2026. Extend its expiration date before sending another email.");
    }
  });

  it("inactive and fully redeemed coupons are blocked", () => {
    expect(getCouponEmailEligibility(coupon({ active: false }), "reminder", NOW).allowed).toBe(false);
    expect(getCouponEmailEligibility(coupon({ redemption_count: 1 }), "initial", NOW).allowed).toBe(false);
  });

  it("expiring-soon needs a future expiration date", () => {
    const e = getCouponEmailEligibility(coupon({ ends_at: null }), "expiring_soon", NOW);
    expect(e.allowed).toBe(false);
  });

  it("expiring-soon within 7 days: allowed, shows days remaining, no warning", () => {
    const e = getCouponEmailEligibility(coupon({ ends_at: "2026-12-11T19:56:00.000Z" }), "expiring_soon", NOW);
    expect(e).toMatchObject({ allowed: true, daysRemaining: 2 });
    expect(e.warning).toBeUndefined();
  });

  it("expiring-soon further out: allowed but warns first", () => {
    const e = getCouponEmailEligibility(coupon(), "expiring_soon", NOW);
    expect(e.allowed).toBe(true);
    expect(e.warning).toMatch(/doesn't expire for 84 days/);
  });

  it("no-expiration coupons can still get initial emails and reminders", () => {
    const c = coupon({ ends_at: null });
    expect(getCouponEmailEligibility(c, "initial", NOW).allowed).toBe(true);
    expect(getCouponEmailEligibility(c, "reminder", NOW).allowed).toBe(true);
  });
});

describe("filters", () => {
  it("Expiring soon = redeemable AND expiring within 7 days", () => {
    expect(isExpiringSoon(coupon({ ends_at: "2026-12-11T19:56:00.000Z" }), NOW)).toBe(true);
    expect(isExpiringSoon(coupon(), NOW)).toBe(false);
    expect(isExpiringSoon(coupon({ ends_at: "2026-12-11T19:56:00.000Z", active: false }), NOW)).toBe(false);
    expect(isExpiringSoon(coupon({ ends_at: "2026-12-01T00:00:00.000Z" }), NOW)).toBe(false); // already expired
  });

  it("each status filter matches only its status", () => {
    const rows = [
      coupon(),
      coupon({ ends_at: "2026-01-01T00:00:00Z" }),
      coupon({ redemption_count: 1 }),
      coupon({ active: false }),
      coupon({ starts_at: "2027-01-01T00:00:00Z" }),
    ];
    const count = (f: Parameters<typeof matchesCouponFilter>[1]) => rows.filter((r) => matchesCouponFilter(r, f, NOW)).length;
    expect(count("all")).toBe(5);
    expect(count("active")).toBe(1);
    expect(count("expired")).toBe(1);
    expect(count("redeemed")).toBe(1);
    expect(count("inactive")).toBe(1);
    expect(count("scheduled")).toBe(1);
  });
});
