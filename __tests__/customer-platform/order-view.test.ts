import { describe, it, expect } from "vitest";
import {
  collectionOwnership,
  customerOrderStatus,
  customerPaymentStatus,
  formatUsd,
  lineTotalCents,
  orderMoneyBreakdown,
  type OrderMoneyInput,
  type OrderStatusInput,
} from "@/lib/customer-platform/order-view";

const o = (p: Partial<OrderStatusInput>): OrderStatusInput => ({ order_status: null, status: null, capture_status: null, ...p });

describe("customerOrderStatus / customerPaymentStatus", () => {
  it("never describes an authorization as payment", () => {
    const auth = o({ order_status: "awaiting_vendor_confirmation", capture_status: "authorized", status: "unpaid" });
    expect(customerPaymentStatus(auth)).toBe("Authorized — not yet charged");
    expect(customerPaymentStatus(auth)).not.toMatch(/^Paid/);
    expect(customerOrderStatus(auth).label).toBe("Sourcing");
  });
  it("shows released authorizations as cancelled and not charged", () => {
    const rel = o({ order_status: "awaiting_vendor_confirmation", capture_status: "authorization_expired" });
    expect(customerOrderStatus(rel).label).toBe("Cancelled");
    expect(customerPaymentStatus(rel)).toMatch(/not charged/);
  });
  it("refunded takes precedence over fulfilment state", () => {
    expect(customerOrderStatus(o({ order_status: "delivered", capture_status: "refunded" })).label).toBe("Refunded");
  });
  it("labels partial refunds without hiding the fulfilment state", () => {
    expect(customerOrderStatus(o({ order_status: "delivered", capture_status: "partially_refunded" })).label).toBe("Delivered · Partially refunded");
  });
  it("legacy paid orders (no capture lifecycle) read as Paid", () => {
    expect(customerPaymentStatus(o({ order_status: "delivered", status: "paid" }))).toBe("Paid");
  });
  it("unknown internal statuses get a neutral label, not an internal code", () => {
    expect(customerOrderStatus(o({ order_status: "some_new_internal_state" })).label).toBe("In progress");
  });
});

describe("collectionOwnership", () => {
  it.each([
    [o({ order_status: "delivered", capture_status: "captured" }), false, "owned"],
    [o({ order_status: "delivered", status: "paid" }), false, "owned"], // legacy
    [o({ order_status: "delivered", capture_status: "partially_refunded" }), false, "owned"],
    [o({ order_status: "outbound_shipping", capture_status: "captured" }), false, "owned"],
    [o({ order_status: "awaiting_vendor_confirmation", capture_status: "authorized" }), false, "pending"],
    [o({ order_status: "order_confirmed", capture_status: "authorization_pending" }), false, "pending"],
    [o({ order_status: "order_created", capture_status: "captured" }), false, "pending"],
    [o({ order_status: "order_confirmed", status: "unpaid" }), false, "pending"],
    [o({ order_status: "order_cancelled", capture_status: "captured" }), false, "excluded"],
    [o({ order_status: "order_refunded" }), false, "excluded"],
    [o({ order_status: "delivered", capture_status: "refunded" }), false, "excluded"],
    [o({ capture_status: "authorization_canceled" }), false, "excluded"],
    [o({ capture_status: "payment_failed" }), false, "excluded"],
    [o({ order_status: "delivered", capture_status: "captured" }), true, "excluded"], // this line was returned
  ])("%j returned=%s → %s", (input, returned, expected) => {
    expect(collectionOwnership(input, returned)).toBe(expected);
  });
});

describe("orderMoneyBreakdown (stored values only)", () => {
  const base: OrderMoneyInput = {
    amount_total: 107_500,
    discount_amount_cents: 2_000,
    discount_source: "welcome",
    store_credit_used_cents: 0,
    fee_breakdown: { shipping: 15, insurance: 12.5, tax: 0 },
    capture_status: "captured",
    captured_amount: 107_500,
  };

  it("uses the order line price, never a later catalogue price", () => {
    // The piece sold at $1,000.00; whatever the product costs today is not an input.
    const r = orderMoneyBreakdown(base, [{ price_usd: 1000, quantity: 1 }], 0);
    expect(r.lines.find((l) => l.key === "merchandise")?.cents).toBe(100_000);
    expect(r.totalCents).toBe(107_500);
  });

  it("itemizes discount, shipping and insurance from the stored breakdown", () => {
    const r = orderMoneyBreakdown(base, [{ price_usd: 1000, quantity: 1 }], 0);
    expect(r.lines.map((l) => [l.key, l.cents])).toEqual([
      ["merchandise", 100_000],
      ["discount", -2_000],
      ["shipping", 1_500],
      ["insurance", 1_250],
    ]);
  });

  it("reports the authorized amount, labelled as not charged, for authorizations", () => {
    const r = orderMoneyBreakdown({ ...base, capture_status: "authorized", captured_amount: null, authorized_amount: 107_500 }, [{ price_usd: 1000, quantity: 1 }], 0);
    expect(r.charged).toEqual({ label: "Authorized (not yet charged)", cents: 107_500 });
  });

  it("released authorizations charged nothing", () => {
    const r = orderMoneyBreakdown({ ...base, capture_status: "authorization_expired", captured_amount: null }, [{ price_usd: 1000, quantity: 1 }], 0);
    expect(r.charged.cents).toBe(0);
  });

  it("falls back to total minus non-cash tenders when nothing else is recorded", () => {
    const r = orderMoneyBreakdown(
      { ...base, capture_status: null, captured_amount: null, store_credit_used_cents: 7_500 },
      [{ price_usd: 1000, quantity: 1 }],
      0,
    );
    expect(r.charged.cents).toBe(100_000);
  });

  it("does not subtract an informational sourcing credit", () => {
    const r = orderMoneyBreakdown(
      { ...base, capture_status: null, captured_amount: null, sourcing_credit_applied: 5_000 },
      [{ price_usd: 1000, quantity: 1 }],
      0,
    );
    expect(r.charged.cents).toBe(107_500);
    expect(r.tenders.find((t) => t.key === "sourcing_credit")?.kind).toBe("info");
  });

  it("passes refunds through unchanged", () => {
    expect(orderMoneyBreakdown(base, [], 12_345).refundedCents).toBe(12_345);
  });

  it("handles numeric strings and quantity", () => {
    expect(lineTotalCents({ price_usd: "19.99", quantity: 3 })).toBe(5_997);
    expect(lineTotalCents({ price_usd: null, quantity: 1 })).toBe(0);
  });
});

describe("formatUsd", () => {
  it("formats cents with a true minus sign", () => {
    expect(formatUsd(123_456)).toBe("$1,234.56");
    expect(formatUsd(-500)).toBe("−$5.00");
  });
});
