import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../helpers/supabase-mock";

const fromMock = vi.fn();
const checkBlacklist = vi.fn();
const piRetrieve = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (...a: unknown[]) => fromMock(...a) } }));
vi.mock("@/lib/stripe", () => ({ stripe: { paymentIntents: { retrieve: (...a: unknown[]) => piRetrieve(...a), capture: vi.fn() } } }));
vi.mock("@/lib/approved-auth", () => ({ getSessionUser: async () => ({ type: "admin" }), isAdmin: () => true }));
vi.mock("@/lib/orders", () => ({
  createShipmentsForOrder: vi.fn(), recordOrderPayment: vi.fn(), sendOrderConfirmationEmail: vi.fn(),
  fetchEmailItems: vi.fn(), getOrderShippingAddress: vi.fn(async () => ({ line1: "1 Main St", postal: "98101", country: "US" })), isShipNowOrder: vi.fn(),
}));
vi.mock("@/lib/order-review", () => ({ checkBlacklist: (...a: unknown[]) => checkBlacklist(...a) }));

const { POST } = await import("@/app/api/admin/orders/[id]/capture-payment/route");

const order = { id: "o1", order_number: "1001", customer_email: "a@b.com", customer_phone_snapshot: null, customer_id: null, stripe_payment_intent_id: "pi_1", capture_status: "authorized" };
const call = (body?: unknown) => POST(
  new NextRequest("http://localhost/api/admin/orders/o1/capture-payment", { method: "POST", body: body ? JSON.stringify(body) : undefined }),
  { params: Promise.resolve({ id: "o1" }) }
);
const match = [{ restrictionId: "r1", matchType: "email", signals: ["email"], reason: "chargeback", blacklistedAt: "2026-01-01", email: "a@b.com" }];

beforeEach(() => { fromMock.mockReset(); checkBlacklist.mockReset(); piRetrieve.mockReset(); });

describe("capture-payment — blacklist re-check at approval", () => {
  it("refuses to capture a blacklisted customer's order without explicit acknowledgement", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: order, error: null }));
    checkBlacklist.mockResolvedValue(match);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ requiresAcknowledgement: true, blacklist: match });
    expect(piRetrieve).not.toHaveBeenCalled();
  });

  it("with acknowledgement, records it and proceeds to the Stripe check", async () => {
    const ackUpdate = chainable({ data: null, error: null });
    fromMock
      .mockReturnValueOnce(chainable({ data: order, error: null }))
      .mockReturnValueOnce(chainable({ data: { review_flags: null }, error: null }))
      .mockReturnValueOnce(ackUpdate);
    checkBlacklist.mockResolvedValue(match);
    piRetrieve.mockResolvedValue({ id: "pi_1", status: "canceled" });
    const res = await call({ acknowledgeBlacklist: true });
    expect(ackUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ review_acknowledged_by: "admin", review_flags: expect.objectContaining({ severity: "blacklist" }) }));
    expect(piRetrieve).toHaveBeenCalled();
    expect(res.status).toBe(409); // the authorization itself is gone — never captured
  });

  it("no match: no acknowledgement needed", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: order, error: null }));
    checkBlacklist.mockResolvedValue([]);
    piRetrieve.mockResolvedValue({ id: "pi_1", status: "canceled" });
    await call();
    expect(piRetrieve).toHaveBeenCalled();
  });
});
