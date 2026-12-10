/**
 * Ship Now orders are authorized at checkout (not charged) so a customer can
 * cancel a mistaken order with no Stripe fee. They are confirmed immediately
 * with a "piece secured" email worded as an authorization.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));
vi.mock("@/lib/stripe", () => ({ stripe: {} }));

const { isShipNowOrder, buildOrderConfirmationHtml } = await import("@/lib/orders");

describe("isShipNowOrder", () => {
  it("is true only when every item is in U.S. inventory", () => {
    expect(isShipNowOrder([{ inventory_type: "available_now" }])).toBe(true);
    expect(isShipNowOrder([{ inventory_type: "available_now" }, { inventory_type: "sourced_for_you" }])).toBe(false);
    expect(isShipNowOrder([{ inventory_type: "sourced_for_you" }])).toBe(false);
    expect(isShipNowOrder([{ inventory_type: null }])).toBe(false);
    expect(isShipNowOrder([])).toBe(false);
  });
});

describe("order confirmation email", () => {
  const base = {
    orderNumber: "BBJ-9001",
    customerName: "Test Buyer",
    customerEmail: "buyer@example.com",
    amountTotalCents: 52_000,
    items: [],
    shippingAddress: null,
  };

  it("Ship Now authorization: piece secured, amount authorized, 24h cancellation", () => {
    const { html, subject } = buildOrderConfirmationHtml({ ...base, isAuthorization: true, authorizedAmountCents: 50_000 });
    expect(subject).toContain("is Confirmed");
    expect(html).toContain("Your piece is secured");
    expect(html).toContain("$500.00 has been authorized");
    expect(html).toContain("Total authorized");
    expect(html).not.toContain("Total paid");
  });

  it("charged orders keep the original wording", () => {
    const { html } = buildOrderConfirmationHtml(base);
    expect(html).toContain("Total paid");
    expect(html).toContain("$520.00");
    expect(html).not.toContain("authorized on your payment method");
  });
});
