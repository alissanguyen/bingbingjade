import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../../helpers/supabase-mock";
import { calculateShipping, calculateStripeFee } from "@/lib/shipping";

// The transaction fee is a gross-up so the business nets the full amount after
// Stripe's cut. Store credit is a payment method that never reaches Stripe, so
// the fee must be grossed up on what Stripe actually charges: never on the
// store-credit portion (BBJ-1342 over-collected $5.80 this way), and not at
// all when store credit covers the whole order.

const validateStoreCreditMock = vi.fn();
const finalizeProductOrderMock = vi.fn((..._args: unknown[]) => Promise.resolve({ orderId: "order-1", orderNumber: "BBJ-9999" }));
vi.mock("@/lib/store-credit", () => ({
  validateStoreCredit: (...args: unknown[]) => validateStoreCreditMock(...args),
  reserveStoreCredit: vi.fn(() => Promise.resolve({ reserved: true })),
  releaseStoreCreditReservation: vi.fn(),
}));
vi.mock("@/lib/orders", () => ({ finalizeProductOrder: (...args: unknown[]) => finalizeProductOrderMock(...args) }));
vi.mock("@/lib/reservations", () => ({ getDepositTotalCents: vi.fn(() => Promise.resolve(0)) }));
vi.mock("@/lib/customer-restrictions", () => ({
  checkCustomerRestriction: vi.fn(() => Promise.resolve({ blocked: false, flagged: false })),
  logBlockedAttempt: vi.fn(),
}));

const couponsCreateMock = vi.fn((..._args: unknown[]) => Promise.resolve({ id: "coupon_test_1" }));
const sessionsCreateMock = vi.fn((..._args: unknown[]) => Promise.resolve({ id: "cs_test_1", url: "https://checkout.stripe.com/cs_test_1" }));
vi.mock("@/lib/stripe", () => ({
  stripe: {
    coupons: { create: (...args: unknown[]) => couponsCreateMock(...args) },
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
  supabaseAdmin: { from: (table: string) => (table === "products" ? productsBuilder : genericBuilder) },
}));

const { POST } = await import("@/app/api/stripe/checkout/route");

// Oregon: domestic zone, no WA sales tax, so the arithmetic is exact.
const ITEM_CENTS = 59500;
const INSURANCE_CENTS = Math.round(ITEM_CENTS * 0.05); // 2975
const SHIPPING_CENTS = calculateShipping("domestic", 1) * 100;
const FEE_BASE_CENTS = ITEM_CENTS + INSURANCE_CENTS + SHIPPING_CENTS;

function request(storeCreditCode?: string) {
  return new NextRequest("http://localhost/api/stripe/checkout", {
    method: "POST",
    body: JSON.stringify({
      items: [{ productId: "prod-1", productName: "Test Bangle" }],
      customerEmail: "buyer@example.com",
      shippingInsurance: true,
      paymentMethod: "standard",
      ...(storeCreditCode ? { storeCreditCode } : {}),
      shippingAddress: { name: "Buyer", line1: "1 Main St", city: "Portland", state: "OR", postal: "97201", country: "US" },
    }),
  });
}

/** Store credit balance; eligible = min(balance, the orderTotalCents it is validated against). */
function withStoreCredit(balanceCents: number) {
  validateStoreCreditMock.mockImplementation(async (p: { orderTotalCents: number }) => ({
    valid: true,
    storeCredit: { id: "sc-1" },
    eligibleAmountCents: Math.min(balanceCents, p.orderTotalCents),
    willForfeitRemainder: false,
  }));
}

type LineItem = { price_data: { product_data: { name: string }; unit_amount: number }; quantity: number };
function sessionLines(): LineItem[] {
  return (sessionsCreateMock.mock.calls[0][0] as { line_items: LineItem[] }).line_items;
}
function feeLine(lines: LineItem[]) {
  return lines.find((l) => l.price_data.product_data.name === "Transaction Fee");
}

beforeEach(() => {
  validateStoreCreditMock.mockReset();
  finalizeProductOrderMock.mockClear();
  couponsCreateMock.mockClear();
  sessionsCreateMock.mockClear();
  process.env.NEXT_PUBLIC_CHECKOUT_MODE = "live";
});

describe("POST /api/stripe/checkout — transaction fee with store credit", () => {
  it("without store credit, charges the fee on the full fee base (unchanged)", async () => {
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(feeLine(sessionLines())?.price_data.unit_amount).toBe(calculateStripeFee(FEE_BASE_CENTS, "domestic"));
  });

  it("grosses the fee up on the Stripe-charged amount only, so Stripe's own fee is covered without over-collecting", async () => {
    withStoreCredit(20000);
    const res = await POST(request("CREDIT200"));
    expect(res.status).toBe(200);

    // Store credit is validated against the total excluding the fee: it never pays a fee.
    expect(validateStoreCreditMock.mock.calls[0][0]).toMatchObject({ orderTotalCents: FEE_BASE_CENTS });

    const lines = sessionLines();
    const fee = feeLine(lines)!.price_data.unit_amount;
    expect(fee).toBe(calculateStripeFee(FEE_BASE_CENTS - 20000, "domestic"));
    expect(fee).toBeLessThan(calculateStripeFee(FEE_BASE_CENTS, "domestic"));
    expect((couponsCreateMock.mock.calls[0][0] as { amount_off: number }).amount_off).toBe(20000);

    // What Stripe charges, and what it keeps (2.9% + 30¢, rounded as Stripe does).
    const charged = lines.reduce((s, l) => s + l.price_data.unit_amount * l.quantity, 0) - 20000;
    const stripeFee = Math.round(charged * 0.029) + 30;
    const owedExFee = FEE_BASE_CENTS - 20000;
    expect(charged - stripeFee).toBeGreaterThanOrEqual(owedExFee); // business made whole
    expect(charged - stripeFee - owedExFee).toBeLessThanOrEqual(1); // and no surplus beyond rounding
  });

  it("charges no fee when store credit covers the whole order (no Stripe payment happens)", async () => {
    withStoreCredit(1_000_000);
    const res = await POST(request("BIGCREDIT"));
    const body = await res.json();
    expect(body.zeroBalance).toBe(true);
    expect(sessionsCreateMock).not.toHaveBeenCalled();

    const args = finalizeProductOrderMock.mock.calls[0][0] as {
      amountTotalCents: number; storeCreditUsedCents: number; feeBreakdown: Record<string, number> | null;
    };
    expect(args.storeCreditUsedCents).toBe(FEE_BASE_CENTS);
    expect(args.amountTotalCents).toBe(FEE_BASE_CENTS);
    expect(args.feeBreakdown?.paypal).toBeUndefined();
    expect(args.feeBreakdown?.bnpl).toBeUndefined();
  });
});
