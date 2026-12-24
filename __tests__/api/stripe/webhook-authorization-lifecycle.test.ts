import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../../helpers/supabase-mock";

const fromMock = vi.fn();
const releaseResources = vi.fn();
const releaseHolds = vi.fn();
const piRetrieve = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (...a: unknown[]) => fromMock(...a) } }));
vi.mock("@/lib/stripe", () => ({
  stripe: { webhooks: { constructEvent: vi.fn() }, checkout: { sessions: { retrieve: vi.fn(), listLineItems: vi.fn() } }, paymentIntents: { retrieve: (...a: unknown[]) => piRetrieve(...a) } },
  webhookSecret: "whsec_test",
  stripeLiveMode: false,
}));
// Handler tests: the cross-mode guard has its own suite (stripe-mode-guard.test.ts).
vi.mock("@/lib/stripe-mode-guard", () => ({ rejectCrossModeEvent: async () => null }));
vi.mock("@/lib/orders", () => ({ upsertCustomer: vi.fn(), saveShippingAddress: vi.fn(), generateOrderNumber: vi.fn(), createShipmentsForOrder: vi.fn(), recordOrderPayment: vi.fn(), finalizeProductOrder: vi.fn() }));
vi.mock("@/lib/discount", () => ({ normalizeEmail: (e: string) => e }));
vi.mock("@/lib/sourcing-classification", () => ({ CREDIT_VALIDITY_DAYS: 30 }));
vi.mock("@/lib/sourcing-emails", () => ({ sendDepositConfirmationEmail: vi.fn() }));
vi.mock("@/lib/shipping", () => ({ MANUAL_CAPTURE_WINDOW_DAYS: { card: 7 } }));
vi.mock("@/lib/store-credit", () => ({ releaseStoreCreditReservation: vi.fn() }));
vi.mock("@/lib/service-requests", () => ({ handleServiceCheckoutCompleted: vi.fn(), reconcileServicePaymentIntent: vi.fn(async () => false) }));
vi.mock("@/lib/stripe-webhook-events", () => ({ beginWebhookEvent: vi.fn(async () => "process"), finishWebhookEvent: vi.fn() }));
vi.mock("@/lib/checkout/holds", () => ({ releaseHoldsForSession: (...a: unknown[]) => releaseHolds(...a) }));
vi.mock("@/lib/order-resources", () => ({ releaseOrderResources: (...a: unknown[]) => releaseResources(...a) }));
// Not a held sourcing deposit: these tests cover order authorizations.
vi.mock("@/lib/sourcing-deposits", () => ({ recordDepositAuthorization: vi.fn(), reconcileDepositPaymentIntent: vi.fn(async () => false) }));
vi.mock("@/lib/sourcing-orders", () => ({ createSourcingOrder: vi.fn() }));
vi.mock("@/lib/sourcing-order-status", () => ({ onSourcingOrderCaptured: vi.fn(async () => {}) }));

const { POST } = await import("@/app/api/stripe/webhook/route");

function post(type: string, object: Record<string, unknown>) {
  return POST(new NextRequest("http://localhost/api/stripe/webhook", { method: "POST", body: JSON.stringify({ id: "evt_1", object: "event", type, data: { object } }) }));
}

beforeEach(() => {
  fromMock.mockReset(); releaseResources.mockReset(); releaseHolds.mockReset(); piRetrieve.mockReset();
  process.env.NEXT_PUBLIC_CHECKOUT_MODE = "test";
});

describe("authorization lifecycle webhooks", () => {
  it("an authorization that expires on Stripe is flagged and its resources released", async () => {
    const flip = chainable({ data: { id: "o1" }, error: null });
    fromMock
      .mockReturnValueOnce(chainable({ data: { id: "o1", order_number: "1001", capture_status: "authorized" }, error: null }))
      .mockReturnValueOnce(flip);
    const res = await post("payment_intent.canceled", { id: "pi_1", status: "canceled", cancellation_reason: "automatic" });
    expect(res.status).toBe(200);
    expect(flip.update).toHaveBeenCalledWith(expect.objectContaining({ capture_status: "authorization_expired", order_status: "order_cancelled" }));
    expect(flip.in).toHaveBeenCalledWith("capture_status", ["authorized", "authorization_pending"]);
    expect(releaseResources).toHaveBeenCalledWith("o1", expect.objectContaining({ createdBy: "system" }));
  });

  it("does not release again when the admin already released the authorization", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: { id: "o1", order_number: "1001", capture_status: "authorization_canceled" }, error: null }));
    await post("payment_intent.canceled", { id: "pi_1", status: "canceled", cancellation_reason: "requested_by_customer" });
    expect(releaseResources).not.toHaveBeenCalled();
  });

  it("an abandoned hosted checkout frees its piece holds", async () => {
    fromMock.mockReturnValue(chainable({ data: null, error: null }));
    await post("checkout.session.expired", { id: "cs_1", metadata: { hold_ref: "abcdefghijklmnop" } });
    expect(releaseHolds).toHaveBeenCalledWith("cs_1");
  });

  it("a pending authorization becomes authorized with Stripe's real capture deadline", async () => {
    const captureBefore = Math.floor(Date.UTC(2026, 11, 17) / 1000);
    piRetrieve.mockResolvedValue({ id: "pi_1", status: "requires_capture", amount_capturable: 164900, payment_method_types: ["card", "klarna"], latest_charge: { created: captureBefore - 7 * 86400, payment_method_details: { type: "card", card: { capture_before: captureBefore } } } });
    const upd = chainable({ data: null, error: null });
    fromMock.mockReturnValueOnce(upd);
    await post("payment_intent.amount_capturable_updated", { id: "pi_1" });
    expect(upd.update).toHaveBeenCalledWith(expect.objectContaining({ capture_status: "authorized", authorized_amount: 164900, capture_payment_method: "card", authorization_expires_at: new Date(captureBefore * 1000).toISOString() }));
    expect(upd.eq).toHaveBeenCalledWith("capture_status", "authorization_pending");
  });
});
