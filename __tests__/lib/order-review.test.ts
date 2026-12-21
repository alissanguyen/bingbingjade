import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));

const {
  buildReviewFlags, householdKey, isCompletedOrder, isStandingSale, matchPreviousOrders, matchRestrictions, splitStreetAndUnit,
} = await import("@/lib/order-review");

describe("household address normalization", () => {
  it("keeps apartment / suite / unit numbers", () => {
    expect(splitStreetAndUnit("123 Main Street", "Apt 4B")).toEqual({ street: "123 main st", unit: "4b" });
    expect(splitStreetAndUnit("123 Main St #4B", null)).toEqual({ street: "123 main st", unit: "4b" });
    expect(splitStreetAndUnit("123 Main St., Suite 200", "")).toEqual({ street: "123 main st", unit: "200" });
  });

  it("matches the same household written differently", () => {
    const a = householdKey({ line1: "123 Main Street", line2: "Apt 4B", postal: "98101-1234", country: "US" });
    const b = householdKey({ line1: "123 main st #4b", line2: null, postal: "98101", country: "us" });
    expect(a).toBe(b);
  });

  it("does NOT match different units in the same building", () => {
    const a = householdKey({ line1: "500 Pine Ave", line2: "Unit 12", postal: "10001", country: "US" });
    const b = householdKey({ line1: "500 Pine Ave", line2: "Unit 13", postal: "10001", country: "US" });
    const building = householdKey({ line1: "500 Pine Ave", line2: null, postal: "10001", country: "US" });
    expect(a).not.toBe(b);
    expect(a).not.toBe(building);
  });

  it("returns null without enough address information", () => {
    expect(householdKey({ line1: "", postal: "1", country: "US" })).toBeNull();
    expect(householdKey(null)).toBeNull();
  });
});

describe("blacklist matching", () => {
  const restrictions = [
    { id: "r1", email: "Bad@Example.com", normalized_email: "bad@example.com", reason: "chargeback", severity: "blocked", created_at: "2025-05-01T00:00:00Z" },
    { id: "r2", address_line1: "500 Pine Ave", address_line2: "Unit 12", postal_code: "10001", country: "US", reason: "fraud", severity: "review" },
  ];

  it("matches by email", () => {
    const m = matchRestrictions({ email: " BAD@example.com ", address: null }, restrictions);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ restrictionId: "r1", matchType: "email", reason: "chargeback" });
  });

  it("matches by unit-aware address", () => {
    const m = matchRestrictions({ email: "ok@example.com", address: { line1: "500 Pine Avenue #12", postal: "10001", country: "US" } }, restrictions);
    expect(m.map((x) => [x.restrictionId, x.matchType])).toEqual([["r2", "address"]]);
  });

  it("does not flag a neighbour in another unit", () => {
    expect(matchRestrictions({ email: "ok@example.com", address: { line1: "500 Pine Ave", line2: "Unit 14", postal: "10001", country: "US" } }, restrictions)).toEqual([]);
  });

  it("reports 'both' when email and address match the same record", () => {
    const m = matchRestrictions(
      { email: "x@y.com", address: { line1: "1 A St", postal: "1", country: "US" } },
      [{ id: "r3", email: "x@y.com", address_line1: "1 A Street", postal_code: "1", country: "US" }]
    );
    expect(m[0].matchType).toBe("both");
  });
});

describe("first-order discount abuse", () => {
  const history = [
    { id: "o1", order_number: "BBJ-1", created_at: "2026-01-01", customer_email: "first@x.com", discount_source: "welcome", status: "paid", order_status: "delivered", capture_status: null, address: { line1: "9 Oak Rd", line2: "Apt 2", postal: "98052", country: "US" } },
    { id: "o2", order_number: "BBJ-2", created_at: "2026-02-01", customer_email: "other@x.com", discount_source: null, status: "unpaid", order_status: "order_cancelled", capture_status: "authorization_canceled", address: { line1: "9 Oak Rd", line2: "Apt 2", postal: "98052", country: "US" } },
    { id: "o3", order_number: "BBJ-3", created_at: "2026-03-01", customer_email: "n@x.com", discount_source: null, status: "paid", order_status: "delivered", capture_status: "captured", address: { line1: "9 Oak Rd", line2: "Apt 3", postal: "98052", country: "US" } },
  ];
  const subject = { email: "new@x.com", address: { line1: "9 Oak Road #2", postal: "98052", country: "US" } };

  it("matches completed orders at the same household only", () => {
    const prev = matchPreviousOrders(subject, history);
    expect(prev.map((p) => p.id)).toEqual(["o1"]);
    expect(prev[0]).toMatchObject({ matchedOn: ["address"], usedFirstOrderDiscount: true });
  });

  it("excludes the order being reviewed", () => {
    expect(matchPreviousOrders({ ...subject, email: "first@x.com" }, history, "o1")).toEqual([]);
  });

  it("treats cancelled / released authorizations as not completed", () => {
    expect(isCompletedOrder({ status: "unpaid", order_status: "order_cancelled", capture_status: "authorization_canceled" })).toBe(false);
    expect(isCompletedOrder({ status: "unpaid", order_status: "order_confirmed", capture_status: "authorized" })).toBe(false);
    expect(isCompletedOrder({ status: "paid", order_status: "order_confirmed", capture_status: "captured" })).toBe(true);
  });

  it("counts only standing sales as sold: cancelled or refunded orders returned the piece", () => {
    // BBJ-1386 shape: cancelled, then refunded; the piece is back to available.
    expect(isStandingSale({ status: "refunded", order_status: "order_cancelled", capture_status: null })).toBe(false);
    expect(isStandingSale({ status: "paid", order_status: "order_refunded", capture_status: "captured" })).toBe(false);
    expect(isStandingSale({ status: "unpaid", order_status: "order_confirmed", capture_status: "authorized" })).toBe(false);
    expect(isStandingSale({ status: "paid", order_status: "order_confirmed", capture_status: "captured" })).toBe(true);
    expect(isStandingSale({ status: "paid", order_status: null, capture_status: null })).toBe(true);
  });

  it("raises an amber flag only when a first-order discount was used", () => {
    const prev = matchPreviousOrders(subject, history);
    const flagged = buildReviewFlags({ blacklist: [], discount: { source: "welcome", amountCents: 2000, isFirstOrderDiscount: true }, previousOrders: prev, subjectEmail: subject.email });
    expect(flagged.severity).toBe("discount_abuse");
    expect(flagged.discountAbuse).toMatchObject({ discountAmountCents: 2000, otherEmails: ["first@x.com"], firstOrderDiscountPreviouslyRedeemed: true });

    const noDiscount = buildReviewFlags({ blacklist: [], discount: null, previousOrders: prev, subjectEmail: subject.email });
    expect(noDiscount.severity).toBe("none");
    const regularCode = buildReviewFlags({ blacklist: [], discount: { source: "campaign", amountCents: 500, isFirstOrderDiscount: false }, previousOrders: prev, subjectEmail: subject.email });
    expect(regularCode.discountAbuse).toBeNull();
  });

  it("blacklist outranks discount abuse", () => {
    const f = buildReviewFlags({
      blacklist: [{ restrictionId: "r", matchType: "email", signals: ["email"], reason: null, severity: "blocked", blacklistedAt: null, email: null }],
      discount: { source: "welcome", amountCents: 1000, isFirstOrderDiscount: true },
      previousOrders: matchPreviousOrders(subject, history),
      subjectEmail: subject.email,
    });
    expect(f.severity).toBe("blacklist");
    expect(f.discountAbuse).not.toBeNull();
  });
});
