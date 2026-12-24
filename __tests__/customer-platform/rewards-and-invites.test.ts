import { describe, it, expect, vi } from "vitest";

// invitations.ts imports the service-role client at module load; the pure
// functions under test never touch it.
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));

import { couponRemainingUses, couponWalletStatus, storeCreditWalletStatus, welcomeCouponWalletStatus } from "@/lib/customer-platform/rewards-view";
import { buildInvitationEmail, decideInviteEligibility, invitationFirstName } from "@/lib/customer-platform/invitations";
import { interpretLinkResult } from "@/lib/customer-platform/link";

const NOW = new Date("2026-12-14T12:00:00Z");

describe("storeCreditWalletStatus (read-only derivation)", () => {
  const sc = { status: "active", remaining_amount_cents: 5_000, starts_at: null, expires_at: "2027-01-01T00:00:00Z" };
  it("active credit", () => expect(storeCreditWalletStatus(sc, NOW)).toBe("active"));
  it("clock-expired credit shows expired even if the row still says active", () => {
    expect(storeCreditWalletStatus({ ...sc, expires_at: "2026-12-01T00:00:00Z" }, NOW)).toBe("expired");
  });
  it("fully used / zero remaining is redeemed", () => {
    expect(storeCreditWalletStatus({ ...sc, status: "fully_used" }, NOW)).toBe("redeemed");
    expect(storeCreditWalletStatus({ ...sc, remaining_amount_cents: 0 }, NOW)).toBe("redeemed");
  });
  it("revoked wins", () => expect(storeCreditWalletStatus({ ...sc, status: "revoked" }, NOW)).toBe("revoked"));
  it("future start is scheduled", () => expect(storeCreditWalletStatus({ ...sc, starts_at: "2026-12-20T00:00:00Z" }, NOW)).toBe("scheduled"));
  it("never mutates its input (viewing cannot reset expiry)", () => {
    const input = Object.freeze({ ...sc });
    storeCreditWalletStatus(input, NOW);
    expect(input.expires_at).toBe("2027-01-01T00:00:00Z");
  });
});

describe("welcomeCouponWalletStatus", () => {
  it("redeemed → expired → first-order eligibility", () => {
    expect(welcomeCouponWalletStatus({ welcome_discount_redeemed_at: "2026-01-01", welcome_coupon_expires_at: null }, 0, NOW)).toBe("redeemed");
    expect(welcomeCouponWalletStatus({ welcome_discount_redeemed_at: null, welcome_coupon_expires_at: "2026-11-01T00:00:00Z" }, 0, NOW)).toBe("expired");
    expect(welcomeCouponWalletStatus({ welcome_discount_redeemed_at: null, welcome_coupon_expires_at: "2027-11-01T00:00:00Z" }, 1, NOW)).toBe("not_eligible");
    expect(welcomeCouponWalletStatus({ welcome_discount_redeemed_at: null, welcome_coupon_expires_at: "2027-11-01T00:00:00Z" }, 0, NOW)).toBe("active");
  });
});

describe("couponWalletStatus delegates to the shop's coupon status", () => {
  it("expired campaign", () => {
    expect(couponWalletStatus({ active: true, starts_at: null, ends_at: "2026-01-01T00:00:00Z", max_total_redemptions: null, redemption_count: 0 }, NOW)).toBe("expired");
  });
  it("active campaign", () => {
    expect(couponWalletStatus({ active: true, starts_at: null, ends_at: "2027-01-01T00:00:00Z", max_total_redemptions: null, redemption_count: 0 }, NOW)).toBe("active");
  });
});

describe("couponRemainingUses", () => {
  it("is the tighter of the per-customer and total caps", () => {
    expect(couponRemainingUses({ max_redemptions_per_customer: 2, max_total_redemptions: 10 }, 1, 9)).toBe(1);
    expect(couponRemainingUses({ max_redemptions_per_customer: null, max_total_redemptions: null }, 5, 5)).toBeNull();
    expect(couponRemainingUses({ max_redemptions_per_customer: 1, max_total_redemptions: null }, 3, 3)).toBe(0);
  });
});

describe("interpretLinkResult", () => {
  it("maps a successful link", () => {
    expect(interpretLinkResult({ status: "ok", customer_id: "c1", created: false, activated: true, orders_linked: 2, store_credits_linked: 1, reviews_opened: 0 })).toEqual({
      status: "ok", customerId: "c1", created: false, activated: true, ordersLinked: 2, storeCreditsLinked: 1, reviewsOpened: 0,
    });
  });
  it.each(["restricted", "closed", "conflict"])("passes through %s", (s) => {
    expect(interpretLinkResult({ status: s, customer_id: null })).toEqual({ status: s });
  });
  it("treats malformed results as errors (never signs in)", () => {
    expect(interpretLinkResult(null)).toEqual({ status: "error" });
    expect(interpretLinkResult({ status: "ok", customer_id: null })).toEqual({ status: "error" });
    expect(interpretLinkResult({ status: "weird", customer_id: "x" })).toEqual({ status: "error" });
  });
});

describe("decideInviteEligibility", () => {
  const customer = { id: "c1", customer_name: "Mai Tran", customer_email: "Mai@Example.com", auth_user_id: null, account_status: "active" };
  const base = { customer, eligibleOrderCount: 2, unsubscribed: false, restricted: false, lastInviteAt: null, inFlight: false, now: NOW };

  it("eligible purchaser gets a normalized address", () => {
    const r = decideInviteEligibility(base);
    expect(r.eligible && r.email).toBe("mai@example.com");
  });
  it.each([
    [{ customer: null }, "not_found"],
    [{ customer: { ...customer, auth_user_id: "u1" } }, "already_activated"],
    [{ customer: { ...customer, account_status: "closed" } }, "account_not_active"],
    [{ eligibleOrderCount: 0 }, "no_purchases"],
    [{ customer: { ...customer, customer_email: "not-an-email" } }, "invalid_email"],
    [{ unsubscribed: true }, "unsubscribed"],
    [{ restricted: true }, "restricted"],
    [{ inFlight: true }, "in_flight"],
    [{ lastInviteAt: new Date(NOW.getTime() - 5 * 86_400_000).toISOString() }, "already_invited"],
  ])("%j → %s", (patch, reason) => {
    const r = decideInviteEligibility({ ...base, ...patch });
    expect(r).toEqual({ eligible: false, reason });
  });
  it("never re-invites, however long ago the invitation was sent (one-time notice)", () => {
    const r = decideInviteEligibility({ ...base, lastInviteAt: new Date(NOW.getTime() - 400 * 86_400_000).toISOString() });
    expect(r).toEqual({ eligible: false, reason: "already_invited" });
  });
});

describe("buildInvitationEmail", () => {
  it("links only to /login and carries no token or email in URLs", () => {
    const { html, text } = buildInvitationEmail("Mai");
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    for (const h of hrefs) {
      expect(h).not.toMatch(/[?&](token|email|e|code)=/i);
    }
    expect(hrefs.some((h) => h.endsWith("/login"))).toBe(true);
    expect(text).toContain("/login");
  });
  it("escapes the greeting name", () => {
    expect(buildInvitationEmail("<b>x</b>").html).not.toContain("<b>x</b>");
  });
  it("advertises only Phase 1 features", () => {
    const { html } = buildInvitationEmail(null);
    for (const word of ["wishlist", "birthday", "recommendation", "preferences questionnaire"]) {
      expect(html.toLowerCase()).not.toContain(word);
    }
  });
  it("derives a safe first name", () => {
    expect(invitationFirstName("Mai Tran")).toBe("Mai");
    expect(invitationFirstName("")).toBeNull();
    expect(invitationFirstName("<script>")).toBeNull();
  });
});
