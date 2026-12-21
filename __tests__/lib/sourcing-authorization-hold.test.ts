import { describe, it, expect, vi, beforeEach } from "vitest";

// Custom sourcing payments use an authorization hold (migration_154):
//  - final purchase → a held order (order_type 'custom'), sourcing records
//    settled on capture / release
//  - deposit → held on the sourcing request, credit created only at capture

// ── Recording Supabase fake ─────────────────────────────────────────────────
type Op = { table: string; op: "select" | "insert" | "update"; payload?: unknown; filters: [string, unknown][] };
const ops: Op[] = [];
let reads: (table: string, filters: [string, unknown][]) => unknown = () => null;
let updateReturns: (table: string, filters: [string, unknown][], payload: unknown) => unknown = () => ({ id: "x" });

function builder(table: string) {
  const rec: Op = { table, op: "select", filters: [] };
  const b: Record<string, unknown> = {};
  const self = () => b;
  for (const m of ["select", "order", "limit", "not", "or", "is", "neq"]) b[m] = vi.fn(self);
  b.eq = vi.fn((k: string, v: unknown) => { rec.filters.push([k, v]); return b; });
  b.in = vi.fn((k: string, v: unknown) => { rec.filters.push([k, v]); return b; });
  b.insert = vi.fn((payload: unknown) => { rec.op = "insert"; rec.payload = payload; ops.push(rec); return b; });
  b.update = vi.fn((payload: unknown) => { rec.op = "update"; rec.payload = payload; ops.push(rec); return b; });
  const result = () => {
    if (rec.op === "insert") return { data: { id: table === "orders" ? "order-1" : "row-1" }, error: null };
    if (rec.op === "update") return { data: updateReturns(table, rec.filters, rec.payload), error: null };
    return { data: reads(table, rec.filters), error: null };
  };
  b.maybeSingle = vi.fn(() => Promise.resolve(result()));
  b.single = vi.fn(() => Promise.resolve(result()));
  b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej);
  return b;
}
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: string) => builder(t) } }));

// ── Stripe fake ─────────────────────────────────────────────────────────────
let piStatus = "requires_capture";
const piCapture = vi.fn((..._a: unknown[]) => Promise.resolve({ status: "succeeded" }));
const piCancel = vi.fn((..._a: unknown[]) => Promise.resolve({ status: "canceled" }));
vi.mock("@/lib/stripe", () => ({
  stripe: {
    paymentIntents: {
      retrieve: vi.fn(() => Promise.resolve({
        id: "pi_1", status: piStatus, payment_method_types: ["card"],
        latest_charge: { created: 1_800_000_000, payment_method_details: { type: "card", card: { capture_before: 1_800_600_000 } } },
      })),
      capture: (...a: unknown[]) => piCapture(...a),
      cancel: (...a: unknown[]) => piCancel(...a),
    },
    checkout: { sessions: { listLineItems: vi.fn(() => Promise.resolve({ data: [
      { description: "Bangle", amount_subtotal: 120000, amount_total: 110000 },
      { description: "Shipping", amount_subtotal: 2000, amount_total: 1800 },
      { description: "Transaction Fee", amount_subtotal: 3600, amount_total: 3300 },
    ] })) } },
  },
}));

const sendAvailability = vi.fn((..._a: unknown[]) => Promise.resolve());
vi.mock("@/lib/orders", () => ({
  upsertCustomer: vi.fn(() => Promise.resolve("cust-1")),
  saveShippingAddress: vi.fn(() => Promise.resolve("addr-1")),
  generateOrderNumber: vi.fn(() => Promise.resolve("BBJ-2000")),
  recordOrderPayment: vi.fn(),
  createShipmentsForOrder: vi.fn(),
  fetchEmailItems: vi.fn(() => Promise.resolve([])),
  sendAvailabilityConfirmationEmail: (...a: unknown[]) => sendAvailability(...a),
  sendOrderConfirmationEmail: vi.fn(),
}));
vi.mock("@/lib/order-review", () => ({ reviewNewOrder: vi.fn(() => Promise.resolve()) }));

const depositEmails = { authorized: vi.fn(), confirmed: vi.fn(), released: vi.fn() };
vi.mock("@/lib/sourcing-emails", () => ({
  sendDepositAuthorizedEmail: (...a: unknown[]) => { depositEmails.authorized(...a); return Promise.resolve(); },
  sendDepositConfirmationEmail: (...a: unknown[]) => { depositEmails.confirmed(...a); return Promise.resolve(); },
  sendDepositReleasedEmail: (...a: unknown[]) => { depositEmails.released(...a); return Promise.resolve(); },
}));

const { createSourcingOrder, onSourcingOrderCaptured, onSourcingOrderReleased } = await import("@/lib/sourcing-orders");
const { recordDepositAuthorization, captureSourcingDeposit, releaseSourcingDeposit, reconcileDepositPaymentIntent } = await import("@/lib/sourcing-deposits");

const find = (table: string, op: Op["op"]) => ops.filter((o) => o.table === table && o.op === op);
const payload = (o: Op | undefined) => (o?.payload ?? {}) as Record<string, unknown>;

const SESSION = {
  id: "cs_1",
  payment_intent: "pi_1",
  amount_total: 115600,
  currency: "usd",
  customer_details: { email: "Buyer@Example.com", name: "Buyer One", phone: null },
  metadata: {
    capture_mode: "manual", payment_method: "standard", sourcing_credit_applied_cents: "10000",
    ship_name: "Buyer One", ship_line1: "1 Main St", ship_city: "Portland", ship_state: "OR", ship_postal: "97201", ship_country: "US",
  },
} as never;

beforeEach(() => {
  ops.length = 0;
  piStatus = "requires_capture";
  piCapture.mockClear(); piCancel.mockClear(); sendAvailability.mockClear();
  depositEmails.authorized.mockClear(); depositEmails.confirmed.mockClear(); depositEmails.released.mockClear();
  reads = () => null;
  updateReturns = () => ({ id: "x" });
});

describe("createSourcingOrder (final purchase → held order)", () => {
  it("records an authorized custom order and links the sourcing records without charging", async () => {
    reads = (table) => (table === "sourcing_requests" ? { customer_email: "buyer@example.com", user_id: null } : null);

    const res = await createSourcingOrder({
      kind: "offer", session: SESSION, sourcingRequestId: "req-1", offerId: "offer-1",
      itemName: "Sourced Bangle", itemPriceCents: 120000, sourcingCreditAppliedCents: 10000,
    });
    expect(res).toMatchObject({ orderId: "order-1", orderNumber: "BBJ-2000", created: true });

    const order = payload(find("orders", "insert")[0]);
    expect(order).toMatchObject({
      order_type: "custom", status: "unpaid", order_status: "awaiting_vendor_confirmation",
      capture_status: "authorized", authorized_amount: 115600, stripe_amount_cents: 115600,
      sourcing_request_id: "req-1", sourcing_credit_applied: 10000, customer_email: "buyer@example.com",
    });
    // Pre-coupon amounts, not the coupon-reduced ones.
    expect(order.fee_breakdown).toEqual({ shipping: 20, paypal: 36 });

    const item = payload(find("order_items", "insert")[0]);
    expect(item).toMatchObject({ product_id: null, product_name: "Sourced Bangle", price_usd: 1200, inventory_type: "sourced_for_you" });

    expect(payload(find("sourcing_credit_ledger", "insert")[0])).toMatchObject({ event_type: "credit_consumed", amount_cents: 10000, order_id: "order-1" });
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ purchase_order_id: "order-1", sourcing_status: "purchase_authorized" });
    expect(payload(find("sourcing_checkout_offers", "update")[0])).toMatchObject({ status: "authorized", order_id: "order-1", stripe_checkout_session_id: "cs_1" });
    expect(payload(find("sourcing_checkout_offers", "update")[0])).not.toHaveProperty("paid_at");
    expect(sendAvailability).toHaveBeenCalledWith(expect.objectContaining({ authorizedAmountCents: 115600 }));
  });

  it("is idempotent per Stripe session (webhook retry)", async () => {
    reads = (table) => (table === "orders" ? { id: "order-9", order_number: "BBJ-1999" } : null);
    const res = await createSourcingOrder({
      kind: "private_link", session: SESSION, sourcingRequestId: "req-1",
      itemName: "x", itemPriceCents: 1, sourcingCreditAppliedCents: 0,
    });
    expect(res).toEqual({ orderId: "order-9", orderNumber: "BBJ-1999", created: false });
    expect(find("orders", "insert")).toHaveLength(0);
  });
});

describe("settling the sourcing records", () => {
  it("on capture: offer/option paid, attempt accepted, request fulfilled", async () => {
    reads = (table) => {
      if (table === "sourcing_requests") return { id: "req-1", sourcing_status: "purchase_authorized" };
      if (table === "sourcing_checkout_offers") return { id: "offer-1", sourcing_attempt_id: "att-1", sourcing_attempt_option_id: "opt-1", status: "authorized" };
      return null;
    };
    await onSourcingOrderCaptured("order-1");
    expect(payload(find("sourcing_checkout_offers", "update")[0])).toMatchObject({ status: "paid" });
    expect(payload(find("sourcing_attempt_options", "update")[0])).toMatchObject({ status: "paid" });
    expect(payload(find("sourcing_attempts", "update")[0])).toMatchObject({ status: "accepted" });
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ sourcing_status: "fulfilled" });
  });

  it("on release: offer canceled, option expired, request back to sourcing", async () => {
    reads = (table) => {
      if (table === "sourcing_requests") return { id: "req-1", sourcing_status: "purchase_authorized" };
      if (table === "sourcing_checkout_offers") return { id: "offer-1", sourcing_attempt_option_id: "opt-1", status: "authorized" };
      return null;
    };
    await onSourcingOrderReleased("order-1");
    expect(payload(find("sourcing_checkout_offers", "update")[0])).toMatchObject({ status: "canceled" });
    expect(payload(find("sourcing_attempt_options", "update")[0])).toMatchObject({ status: "expired" });
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ sourcing_status: "in_progress" });
  });

  it("ignores orders that aren't a sourcing purchase (e.g. a product order that spent sourcing credit)", async () => {
    await onSourcingOrderCaptured("order-x");
    await onSourcingOrderReleased("order-x");
    expect(ops.filter((o) => o.op === "update")).toHaveLength(0);
  });
});

const REQ = {
  id: "req-1", customer_email: "buyer@example.com", customer_name: "Buyer One", user_id: null, category: "bangle",
  request_type: "premium", deposit_amount_cents: 15000, sourcing_status: "queued", stripe_checkout_session_id: "cs_dep",
  stripe_payment_intent_id: "pi_1", public_token: "tok",
};

describe("sourcing deposit hold", () => {
  it("checkout completion records the authorization only: no credit, 'received' email", async () => {
    reads = () => ({ ...REQ, payment_status: "awaiting_payment" });
    await recordDepositAuthorization({ id: "cs_dep", payment_intent: "pi_1", metadata: {} } as never, "req-1");
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ payment_status: "authorized", stripe_payment_intent_id: "pi_1" });
    expect(find("sourcing_credit_ledger", "insert")).toHaveLength(0);
    expect(depositEmails.authorized).toHaveBeenCalled();
    expect(depositEmails.confirmed).not.toHaveBeenCalled();
  });

  it("admin capture charges the hold, creates the credit once and sends the confirmation", async () => {
    reads = (table) => (table === "sourcing_requests" ? { ...REQ, payment_status: "authorized" } : null);
    updateReturns = (table) => (table === "sourcing_requests" ? { ...REQ, payment_status: "paid" } : { id: "x" });
    await captureSourcingDeposit("req-1");
    expect(piCapture).toHaveBeenCalledWith("pi_1", {}, { idempotencyKey: "capture_sourcing_deposit_req-1" });
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ payment_status: "paid" });
    expect(payload(find("sourcing_credit_ledger", "insert")[0])).toMatchObject({ event_type: "credit_created", amount_cents: 15000 });
    expect(depositEmails.confirmed).toHaveBeenCalled();
  });

  it("a lost race on capture (already flipped) creates no second credit", async () => {
    reads = (table) => (table === "sourcing_requests" ? { ...REQ, payment_status: "authorized" } : null);
    updateReturns = () => null; // conditional update matched nothing
    await captureSourcingDeposit("req-1");
    expect(find("sourcing_credit_ledger", "insert")).toHaveLength(0);
    expect(depositEmails.confirmed).not.toHaveBeenCalled();
  });

  it("admin release cancels the hold, cancels the request, charges nothing", async () => {
    reads = () => ({ ...REQ, payment_status: "authorized" });
    updateReturns = () => ({ ...REQ, payment_status: "authorization_released" });
    await releaseSourcingDeposit("req-1", { notifyCustomer: true });
    expect(piCancel).toHaveBeenCalledWith("pi_1", {}, { idempotencyKey: "release_sourcing_deposit_req-1" });
    expect(piCapture).not.toHaveBeenCalled();
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ payment_status: "authorization_released", sourcing_status: "cancelled" });
    expect(depositEmails.released).toHaveBeenCalled();
  });

  it("refuses to release a captured deposit", async () => {
    reads = () => ({ ...REQ, payment_status: "paid" });
    await expect(releaseSourcingDeposit("req-1", { notifyCustomer: true })).rejects.toThrow(/already been captured/);
    expect(piCancel).not.toHaveBeenCalled();
  });

  it("webhook: an expired hold marks the deposit released without emailing", async () => {
    reads = () => ({ id: "req-1", payment_status: "authorized" });
    updateReturns = () => ({ ...REQ, payment_status: "authorization_released" });
    const handled = await reconcileDepositPaymentIntent({ id: "pi_1", status: "canceled" } as never);
    expect(handled).toBe(true);
    expect(payload(find("sourcing_requests", "update")[0])).toMatchObject({ payment_status: "authorization_released" });
    expect(depositEmails.released).not.toHaveBeenCalled();
  });

  it("webhook: a PaymentIntent that isn't a deposit is left to the order handlers", async () => {
    expect(await reconcileDepositPaymentIntent({ id: "pi_other", status: "canceled" } as never)).toBe(false);
  });
});
