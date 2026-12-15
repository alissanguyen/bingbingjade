/**
 * Tests for the discount validation engine.
 *
 * All Supabase calls are mocked — this tests the pure logic of
 * discount computation, validation, and abuse prevention.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mock supabase-admin ────────────────────────────────────────────────────────

// vi.mock is hoisted to the top of the file, so we use vi.hoisted() to
// create the mock object before the hoist boundary.
const mockChain = vi.hoisted(() => ({
  from: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  neq: vi.fn(),
  is: vi.fn(),
  maybeSingle: vi.fn(),
  single: vi.fn(),
  in: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: mockChain,
}));

import {
  computeTieredDiscountCents,
  TIER_HIGH_THRESHOLD_CENTS,
  TIER_HIGH_DISCOUNT_CENTS,
  TIER_LOW_DISCOUNT_CENTS,
  validateDiscount,
  commitDiscount,
  processReferralRewardOnDelivery,
  generateReferralCode,
  normalizeEmail,
} from "@/lib/discount";

// ── Shared mock helpers ────────────────────────────────────────────────────────

/**
 * Reset all mocks before each test:
 * - Clear call history and any queued Once values
 * - Chain methods return mockChain (so calls can be chained)
 * - Terminal methods resolve to { data: null, error: null } by default
 */
function resetMocks() {
  // resetAllMocks (not clearAllMocks) so queued *Once values never leak between tests.
  vi.resetAllMocks();

  // All chain methods return mockChain so callers can keep chaining
  mockChain.from.mockReturnValue(mockChain);
  mockChain.select.mockReturnValue(mockChain);
  mockChain.insert.mockReturnValue(mockChain);
  mockChain.update.mockReturnValue(mockChain);
  mockChain.eq.mockReturnValue(mockChain);
  mockChain.neq.mockReturnValue(mockChain);
  mockChain.is.mockReturnValue(mockChain);
  mockChain.in.mockReturnValue(mockChain);

  // Terminal methods resolve to null by default (safe no-op)
  mockChain.maybeSingle.mockResolvedValue({ data: null, error: null });
  mockChain.single.mockResolvedValue({ data: null, error: null });
  mockChain.rpc.mockResolvedValue({ data: null, error: null });
}

// ── computeTieredDiscountCents ─────────────────────────────────────────────────

describe("computeTieredDiscountCents", () => {
  it("returns $10 for subtotals below $150", () => {
    expect(computeTieredDiscountCents(14900)).toBe(TIER_LOW_DISCOUNT_CENTS); // $149
    expect(computeTieredDiscountCents(1000)).toBe(TIER_LOW_DISCOUNT_CENTS);
    expect(computeTieredDiscountCents(14999)).toBe(TIER_LOW_DISCOUNT_CENTS);
  });

  it("returns $20 for subtotals at exactly $150", () => {
    expect(computeTieredDiscountCents(15000)).toBe(TIER_HIGH_DISCOUNT_CENTS);
  });

  it("returns $20 for subtotals above $150", () => {
    expect(computeTieredDiscountCents(15001)).toBe(TIER_HIGH_DISCOUNT_CENTS);
    expect(computeTieredDiscountCents(50000)).toBe(TIER_HIGH_DISCOUNT_CENTS);
  });

  it("tier thresholds are correct constants", () => {
    expect(TIER_HIGH_THRESHOLD_CENTS).toBe(15000);
    expect(TIER_HIGH_DISCOUNT_CENTS).toBe(2000);
    expect(TIER_LOW_DISCOUNT_CENTS).toBe(1000);
  });
});

// ── Tiered discount upgrade/downgrade ─────────────────────────────────────────

describe("tiered discount upgrade/downgrade", () => {
  it("upgrades from $10 to $20 when subtotal reaches the threshold", () => {
    expect(computeTieredDiscountCents(14999)).toBe(1000); // just below → $10
    expect(computeTieredDiscountCents(15000)).toBe(2000); // at threshold → $20
  });

  it("downgrades from $20 to $10 when subtotal drops below the threshold", () => {
    expect(computeTieredDiscountCents(15001)).toBe(2000); // above → $20
    expect(computeTieredDiscountCents(14999)).toBe(1000); // drops below → $10
  });
});

// ── normalizeEmail ─────────────────────────────────────────────────────────────

describe("normalizeEmail", () => {
  it("lowercases and trims", () => {
    expect(normalizeEmail("  User@Example.COM  ")).toBe("user@example.com");
    expect(normalizeEmail("HELLO@WORLD.IO")).toBe("hello@world.io");
  });
});

// ── generateReferralCode ───────────────────────────────────────────────────────

describe("generateReferralCode", () => {
  it("generates an 8-character code", () => {
    const code = generateReferralCode();
    expect(code).toHaveLength(8);
  });

  it("only uses allowed characters (no 0, 1, O, I, L)", () => {
    const forbidden = /[01OIL]/;
    for (let i = 0; i < 20; i++) {
      expect(generateReferralCode()).not.toMatch(forbidden);
    }
  });

  it("generates different codes on successive calls", () => {
    const codes = new Set(Array.from({ length: 10 }, () => generateReferralCode()));
    expect(codes.size).toBeGreaterThan(1);
  });
});

// ── validateDiscount — welcome flow ───────────────────────────────────────────
//
// Call order when no discount code is provided:
//   1. validateStoreCreditDiscount → maybySingle (customers table)
//   2. validateWelcomeDiscount     → maybySingle (email_subscribers table)
//   3. validateWelcomeDiscount     → maybySingle (customers table, paid_order_count check)

describe("validateDiscount — email-only welcome discount (disabled 2026-12-15)", () => {
  beforeEach(resetMocks);

  // Security remediation: a benefit is never granted just because an email was
  // typed at checkout. Every current subscriber has a welcome CODE (tested in
  // the subscriber-coupon suite); the codeless path is off.
  it("does not auto-apply a welcome discount from the email alone", async () => {
    mockChain.maybeSingle.mockResolvedValue({
      data: { id: "sub-1", welcome_discount_redeemed_at: null, welcome_coupon_code: null },
      error: null,
    });
    const result = await validateDiscount({ customerEmail: "new@test.com", subtotalCents: 14900 });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.error).toBe("A discount code is required.");
  });

  it("does not look up the email at all when no code is given", async () => {
    await validateDiscount({ customerEmail: "anyone@test.com", subtotalCents: 20000 });
    expect(mockChain.from).not.toHaveBeenCalled();
  });
});

describe("validateDiscount — referral discount", () => {
  beforeEach(resetMocks);

  it("grants referral discount for a new customer using a valid code", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({  // (1) referrer lookup
        data: { id: "referrer-1", customer_email: "referrer@test.com", referral_code: "ABCD1234" },
        error: null,
      })
      .mockResolvedValueOnce({ data: { customer_email: "referrer@test.com" }, error: null }) // owner's own email (self-referral check)
      .mockResolvedValueOnce({ data: null, error: null })  // (2) referred: new customer
      .mockResolvedValueOnce({ data: null, error: null }); // (3) no existing referral

    const result = await validateDiscount({
      customerEmail: "new@test.com",
      discountCode: "ABCD1234",
      subtotalCents: 14900,
    });

    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.source).toBe("referral");
      expect(result.discountAmountCents).toBe(1000);
      expect(result.referrerCustomerId).toBe("referrer-1");
    }
  });

  it("blocks self-referral (result is invalid)", async () => {
    mockChain.maybeSingle.mockResolvedValueOnce({  // (1) referrer = same email as buyer
      data: { id: "cust-1", customer_email: "user@test.com", referral_code: "SELFREF1" },
      error: null,
    }).mockResolvedValueOnce({ data: { customer_email: "user@test.com" }, error: null });
    // Falls through to campaign lookup → default null → "Invalid discount code."

    const result = await validateDiscount({
      customerEmail: "user@test.com",
      discountCode: "SELFREF1",
      subtotalCents: 14900,
    });

    expect(result.valid).toBe(false);
  });

  it("blocks the owner's code when they are signed in, even with another email typed", async () => {
    mockChain.maybeSingle.mockResolvedValueOnce({
      data: { id: "cust-1", customer_email: "user@test.com", referral_code: "SELFREF2" }, error: null,
    });

    const result = await validateDiscount({
      customerEmail: "someone-else@test.com",
      discountCode: "SELFREF2",
      subtotalCents: 14900,
      verifiedCustomerId: "cust-1",
    });

    expect(result).toMatchObject({ valid: false });
  });

  it("blocks referral for returning customers (result is invalid)", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({  // (1) referrer found
        data: { id: "ref-1", customer_email: "referrer@test.com", referral_code: "REFCODE1" },
        error: null,
      })
      .mockResolvedValueOnce({ data: { customer_email: "referrer@test.com" }, error: null }) // owner's own email (self-referral check)
      .mockResolvedValueOnce({  // (2) referred customer has paid orders → blocked
        data: { id: "existing-cust", paid_order_count: 3 },
        error: null,
      });

    const result = await validateDiscount({
      customerEmail: "returning@test.com",
      discountCode: "REFCODE1",
      subtotalCents: 14900,
    });

    expect(result.valid).toBe(false);
  });

  it("blocks duplicate referral use for same code + email (result is invalid)", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({  // (1) referrer found
        data: { id: "ref-1", customer_email: "referrer@test.com", referral_code: "DUPREF12" },
        error: null,
      })
      .mockResolvedValueOnce({ data: { customer_email: "referrer@test.com" }, error: null }) // owner's own email (self-referral check)
      .mockResolvedValueOnce({ data: null, error: null })  // (2) new customer
      .mockResolvedValueOnce({                              // (3) existing active referral found
        data: { id: "existing-referral", status: "pending" },
        error: null,
      });

    const result = await validateDiscount({
      customerEmail: "new@test.com",
      discountCode: "DUPREF12",
      subtotalCents: 14900,
    });

    expect(result.valid).toBe(false);
  });

  it("returns invalid when code is not a referral code and not a campaign code", async () => {
    // Referral lookup: not found; campaign lookup: not found (both default to null)
    const result = await validateDiscount({
      customerEmail: "buyer@test.com",
      discountCode: "BADCODE",
      subtotalCents: 14900,
    });

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.error).toContain("Invalid discount code");
    }
  });
});

// ── validateDiscount — no stacking ────────────────────────────────────────────

describe("validateDiscount — no stacking (single discount per checkout)", () => {
  beforeEach(resetMocks);

  it("when a referral code is provided, only referral/campaign paths run (not welcome)", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({  // referrer found
        data: { id: "ref-1", customer_email: "referrer@test.com", referral_code: "REFCODE2" },
        error: null,
      })
      .mockResolvedValueOnce({ data: null, error: null })  // new customer
      .mockResolvedValueOnce({ data: null, error: null }); // no existing referral

    const result = await validateDiscount({
      customerEmail: "subscriber@test.com",
      discountCode: "REFCODE2",
      subtotalCents: 14900,
    });

    // Exactly one discount source — referral
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.source).toBe("referral");
      expect(result.discountAmountCents).toBe(1000);
    }
  });

  it("never auto-applies legacy store credit from a typed email (remediation 2026-12-15)", async () => {
    mockChain.maybeSingle.mockResolvedValue({  // customer has credit
      data: { id: "cust-1", store_credit_balance: 15.0 },
      error: null,
    });

    const result = await validateDiscount({
      customerEmail: "loyal@test.com",
      subtotalCents: 20000,
    });

    expect(result.valid).toBe(false);
    expect(mockChain.from).not.toHaveBeenCalledWith("customers");
  });
});

// ── validateDiscount — empty cart guard ───────────────────────────────────────

describe("validateDiscount — empty cart guard", () => {
  beforeEach(resetMocks);

  it("returns invalid for zero subtotal", async () => {
    const result = await validateDiscount({
      customerEmail: "buyer@test.com",
      subtotalCents: 0,
    });

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.error).toContain("empty");
    }
  });
});

// ── commitDiscount ─────────────────────────────────────────────────────────────

describe("commitDiscount", () => {
  beforeEach(resetMocks);

  it("marks welcome discount as redeemed on subscriber and customer", async () => {
    await commitDiscount({
      source: "welcome",
      customerEmail: "buyer@test.com",
      customerId: "cust-abc",
      orderId: "order-123",
      discountAmountCents: 1000,
    });

    // Should update subscriber + customer (2 calls)
    expect(mockChain.update).toHaveBeenCalledTimes(2);
  });

  it("uses .is(null) guard for welcome discount idempotency", async () => {
    await commitDiscount({
      source: "welcome",
      customerEmail: "buyer@test.com",
      customerId: "cust-abc",
      orderId: "order-123",
      discountAmountCents: 1000,
    });

    expect(mockChain.is).toHaveBeenCalledWith("welcome_discount_redeemed_at", null);
  });

  it("inserts a coupon_redemption record for campaign discounts", async () => {
    // Recorded via redeem_coupon_campaign() (migration_137), which locks the
    // campaign row; paid orders are always recorded (p_enforce_limits = false).
    mockChain.rpc.mockResolvedValueOnce({ data: "redemption-1", error: null });

    const result = await commitDiscount({
      source: "campaign",
      customerEmail: "buyer@test.com",
      customerId: "cust-abc",
      orderId: "order-123",
      discountAmountCents: 1000,
      campaignId: "camp-xyz",
    });

    expect(mockChain.rpc).toHaveBeenCalledWith("redeem_coupon_campaign", expect.objectContaining({
      p_campaign_id: "camp-xyz",
      p_customer_email: "buyer@test.com",
      p_order_id: "order-123",
      p_enforce_limits: false,
    }));
    expect(result.couponRedemptionId).toBe("redemption-1");
  });

  it("inserts a referral record for referral discounts", async () => {
    mockChain.single.mockResolvedValueOnce({ data: { id: "referral-1" }, error: null });

    const result = await commitDiscount({
      source: "referral",
      customerEmail: "new@test.com",
      customerId: "cust-new",
      orderId: "order-456",
      discountAmountCents: 1000,
      referrerCustomerId: "referrer-1",
      referralCode: "ABCD1234",
    });

    expect(mockChain.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "pending" }));
    expect(result.referralId).toBe("referral-1");
  });

  it("records a self-referral as cancelled so it can never be paid", async () => {
    mockChain.single.mockResolvedValueOnce({ data: { id: "referral-2" }, error: null });

    await commitDiscount({
      source: "referral",
      customerEmail: "sandy@test.com",
      customerId: "sandy",
      orderId: "order-456",
      discountAmountCents: 2000,
      referrerCustomerId: "sandy",
      referralCode: "FGVAYW38",
    });

    expect(mockChain.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
  });

  it("returns empty object for store_credit (no additional DB write at commit time)", async () => {
    const result = await commitDiscount({
      source: "store_credit",
      customerEmail: "loyal@test.com",
      customerId: "cust-1",
      orderId: "order-789",
      discountAmountCents: 1500,
    });

    expect(result).toEqual({});
  });

  it("is idempotent for welcome — calling twice does not error (filter prevents double-write)", async () => {
    // Both calls should succeed without throwing
    await expect(
      commitDiscount({
        source: "welcome",
        customerEmail: "buyer@test.com",
        customerId: "cust-abc",
        orderId: "order-123",
        discountAmountCents: 1000,
      })
    ).resolves.toEqual({ potentialAbuse: false });

    await expect(
      commitDiscount({
        source: "welcome",
        customerEmail: "buyer@test.com",
        customerId: "cust-abc",
        orderId: "order-123",
        discountAmountCents: 1000,
      })
    ).resolves.toEqual({ potentialAbuse: false });
  });
});

// ── processReferralRewardOnDelivery ───────────────────────────────────────────

describe("processReferralRewardOnDelivery", () => {
  beforeEach(resetMocks);

  it("issues $10 credit to referrer and returns their customerId", async () => {
    mockChain.maybeSingle.mockResolvedValueOnce({  // referral lookup
      data: {
        id: "ref-1",
        status: "pending",
        referrer_customer_id: "referrer-1",
        discount_amount_cents: 1000,
      },
      error: null,
    });
    mockChain.maybeSingle
      .mockResolvedValueOnce({ data: { customer_id: "buyer-1", customer_email: "buyer@test.com" }, error: null }) // the order as placed
      .mockResolvedValueOnce({ data: { customer_email: "referrer@test.com" }, error: null }); // referrer's email
    mockChain.single.mockResolvedValueOnce({  // referrer customer lookup
      data: { id: "referrer-1", store_credit_balance: 0 },
      error: null,
    });

    const result = await processReferralRewardOnDelivery("order-123", "ref-1", 30000);

    expect(result).toEqual({ referrerCustomerId: "referrer-1", rewardDollars: 10 });
    expect(mockChain.insert).toHaveBeenCalled(); // store_credit_ledger entry
    expect(mockChain.update).toHaveBeenCalled(); // balance + referral status update
  });

  it("is idempotent — does not issue reward if already rewarded", async () => {
    mockChain.maybeSingle.mockResolvedValueOnce({
      data: {
        id: "ref-1",
        status: "rewarded",  // already processed
        referrer_customer_id: "referrer-1",
        discount_amount_cents: 1000,
      },
      error: null,
    });

    const result = await processReferralRewardOnDelivery("order-123", "ref-1", 30000);

    expect(result).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled();
  });

  it("referral reward is issued exactly once (second call is a no-op)", async () => {
    // First call: pending → issues reward
    mockChain.maybeSingle.mockResolvedValueOnce({
      data: { id: "ref-1", status: "pending", referrer_customer_id: "ref-cust", discount_amount_cents: 1000 },
      error: null,
    });
    mockChain.maybeSingle
      .mockResolvedValueOnce({ data: { customer_id: "buyer-1", customer_email: "buyer@test.com" }, error: null }) // the order as placed
      .mockResolvedValueOnce({ data: { customer_email: "referrer@test.com" }, error: null }); // referrer's email
    mockChain.single.mockResolvedValueOnce({
      data: { id: "ref-cust", store_credit_balance: 0 },
      error: null,
    });

    const first = await processReferralRewardOnDelivery("order-1", "ref-1", 30000);
    expect(first).toEqual({ referrerCustomerId: "ref-cust", rewardDollars: 10 });
    expect(mockChain.insert).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    // Re-setup chain after clearAllMocks
    mockChain.from.mockReturnValue(mockChain);
    mockChain.select.mockReturnValue(mockChain);
    mockChain.eq.mockReturnValue(mockChain);
    mockChain.in.mockReturnValue(mockChain);
    mockChain.maybeSingle.mockResolvedValue({ data: null, error: null });
    mockChain.single.mockResolvedValue({ data: null, error: null });

    // Second call: already rewarded → no-op
    mockChain.maybeSingle.mockResolvedValueOnce({
      data: { id: "ref-1", status: "rewarded", referrer_customer_id: "ref-cust", discount_amount_cents: 1000 },
      error: null,
    });

    const second = await processReferralRewardOnDelivery("order-1", "ref-1", 30000);
    expect(second).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled();
  });

  it("pays nothing when the referrer placed the order themselves, and cancels the referral", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({ data: { id: "ref-1", status: "pending", referrer_customer_id: "sandy", discount_amount_cents: 2000 }, error: null })
      .mockResolvedValueOnce({ data: { customer_id: "sandy", customer_email: "sandy@test.com" }, error: null });

    const result = await processReferralRewardOnDelivery("order-123", "ref-1", 203842);

    expect(result).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled(); // no ledger credit
    expect(mockChain.update).toHaveBeenCalledWith({ status: "cancelled" });
  });

  it("pays nothing when the order used another email saved on the referrer's record", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({ data: { id: "ref-1", status: "pending", referrer_customer_id: "sandy", discount_amount_cents: 2000 }, error: null })
      .mockResolvedValueOnce({ data: { customer_id: "other-record", customer_email: "Sandy.Alt@Test.com " }, error: null })
      .mockResolvedValueOnce({ data: { customer_email: "sandy@test.com" }, error: null });
    // The referrer's other saved emails (customer_emails) end their query on .eq().
    mockChain.from.mockImplementation((t: string) =>
      t === "customer_emails" ? ({ select: () => ({ eq: () => Promise.resolve({ data: [{ email: "sandy.alt@test.com" }], error: null }) }) } as never) : mockChain);

    const result = await processReferralRewardOnDelivery("order-123", "ref-1", 203842);

    expect(result).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled();
  });

  it("pays nothing, and leaves the referral pending, when it can't check the order", async () => {
    mockChain.maybeSingle
      .mockResolvedValueOnce({ data: { id: "ref-1", status: "pending", referrer_customer_id: "r", discount_amount_cents: 1000 }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "timeout" } });

    expect(await processReferralRewardOnDelivery("order-123", "ref-1", 30000)).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled();
    expect(mockChain.update).not.toHaveBeenCalled();
  });

  it("does not issue reward for cancelled referrals", async () => {
    mockChain.maybeSingle.mockResolvedValueOnce({
      data: {
        id: "ref-1",
        status: "cancelled",
        referrer_customer_id: "referrer-1",
        discount_amount_cents: 1000,
      },
      error: null,
    });

    const result = await processReferralRewardOnDelivery("order-123", "ref-1", 30000);

    expect(result).toBeNull();
    expect(mockChain.insert).not.toHaveBeenCalled();
  });

  it("returns null if referral record does not exist", async () => {
    // Default: maybySingle resolves to { data: null }
    const result = await processReferralRewardOnDelivery("order-999", "ref-missing", 30000);

    expect(result).toBeNull();
  });
});
