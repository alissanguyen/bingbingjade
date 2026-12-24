import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../../helpers/supabase-mock";

// When store credit covers the whole order, the order is created at checkout
// (no Stripe session, no webhook). It must carry the same discount record a
// paid session carries to the webhook: without the referrer and code, the
// referred customer got the discount but no referral was recorded, so the
// referrer was never rewarded.

const REFERRAL = {
  valid: true,
  source: "referral",
  discountAmountCents: 2000,
  referralCode: "FRIEND20",
  referrerCustomerId: "referrer-1",
};

vi.mock("@/lib/discount", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/discount")>();
  return { ...actual, validateDiscount: vi.fn(() => Promise.resolve(REFERRAL)) };
});
vi.mock("@/lib/store-credit", () => ({
  validateStoreCredit: vi.fn(async (p: { orderTotalCents: number }) => ({
    valid: true,
    storeCredit: { id: "sc-1" },
    eligibleAmountCents: p.orderTotalCents,
    willForfeitRemainder: false,
  })),
  reserveStoreCredit: vi.fn(() => Promise.resolve({ reserved: true })),
  releaseStoreCreditReservation: vi.fn(),
}));
const finalizeProductOrderMock = vi.fn((..._args: unknown[]) => Promise.resolve({ orderId: "order-1", orderNumber: "BBJ-9999" }));
vi.mock("@/lib/orders", () => ({ finalizeProductOrder: (...args: unknown[]) => finalizeProductOrderMock(...args) }));
vi.mock("@/lib/reservations", () => ({ getDepositTotalCents: vi.fn(() => Promise.resolve(0)) }));
vi.mock("@/lib/customer-restrictions", () => ({
  checkCustomerRestriction: vi.fn(() => Promise.resolve({ blocked: false, flagged: false })),
  logBlockedAttempt: vi.fn(),
}));
vi.mock("@/lib/checkout/holds", () => ({
  claimCheckoutHolds: vi.fn(() => Promise.resolve({ ok: true, priorSessionIds: [] })),
  attachSessionToHolds: vi.fn(),
  releaseHoldsForRef: vi.fn(),
  isValidHoldRef: () => true,
}));
const sessionsCreateMock = vi.fn();
vi.mock("@/lib/stripe", () => ({
  stripe: {
    coupons: { create: vi.fn(() => Promise.resolve({ id: "coupon_test_1" })) },
    checkout: { sessions: { create: (...args: unknown[]) => sessionsCreateMock(...args) } },
  },
}));

const PRODUCT = {
  id: "prod-1",
  name: "Test Bangle",
  status: "available",
  is_published: true,
  price_display_usd: 595,
  sale_price_usd: null,
  public_id: "pub1",
  slug: "test-bangle",
  quick_ship: true,
};
const productsBuilder = chainable({ data: PRODUCT, error: null });
const genericBuilder = chainable({ data: null, error: null });
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: (table: string) => (table === "products" ? productsBuilder : genericBuilder),
    rpc: () => Promise.resolve({ data: null, error: null }),
  },
}));

const legacy = await import("@/app/api/stripe/checkout/route");
const hosted = await import("@/app/api/stripe/hosted-checkout/route");

const address = { name: "Friend", line1: "1 Main St", city: "Portland", state: "OR", postal: "97201", country: "US" };

beforeEach(() => {
  finalizeProductOrderMock.mockClear();
  sessionsCreateMock.mockClear();
  process.env.NEXT_PUBLIC_CHECKOUT_MODE = "live";
});

function discountMetaPassed() {
  expect(sessionsCreateMock).not.toHaveBeenCalled();
  expect(finalizeProductOrderMock).toHaveBeenCalledTimes(1);
  return (finalizeProductOrderMock.mock.calls[0][0] as { discountMeta: Record<string, unknown> | null }).discountMeta;
}

describe("zero-balance orders keep the referral record", () => {
  it("legacy checkout passes the referrer and code to the order", async () => {
    const res = await legacy.POST(new NextRequest("http://localhost/api/stripe/checkout", {
      method: "POST",
      body: JSON.stringify({
        items: [{ productId: "prod-1", productName: "Test Bangle" }],
        customerEmail: "friend@example.com",
        discountCode: "FRIEND20",
        storeCreditCode: "BIGCREDIT",
        paymentMethod: "standard",
        shippingAddress: address,
      }),
    }));
    expect((await res.json()).zeroBalance).toBe(true);
    expect(discountMetaPassed()).toMatchObject({ source: "referral", amountCents: 2000, code: "FRIEND20", referrerCustomerId: "referrer-1" });
  });

  it("hosted checkout passes the referrer and code to the order", async () => {
    const res = await hosted.POST(new NextRequest("http://localhost/api/stripe/hosted-checkout", {
      method: "POST",
      body: JSON.stringify({
        items: [{ productId: "prod-1", productName: "Test Bangle" }],
        country: "US",
        holdRef: "test-hold-ref-0001",
        email: "friend@example.com",
        discountCode: "FRIEND20",
        storeCreditCode: "BIGCREDIT",
        shippingAddress: address,
      }),
    }));
    expect((await res.json()).zeroBalance).toBe(true);
    expect(discountMetaPassed()).toMatchObject({ source: "referral", amountCents: 2000, code: "FRIEND20", referrerCustomerId: "referrer-1" });
  });
});
