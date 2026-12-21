import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../helpers/supabase-mock";

// The custom-sourcing offer checkout must (1) hold the card instead of
// charging it, and (2) tag the session so the webhook routes it to the
// sourcing-offer handler: it used to send only `type: "sourcing_checkout"`,
// which the webhook never matched, so a payment would have been taken without
// ever being recorded.

const OFFER = {
  id: "offer-1", public_token: "tok", status: "pending_checkout", expires_at: null,
  title_snapshot: "Sourced Bangle", images_snapshot_json: [], price_cents: 120000, sourcing_credit_applied_cents: 10000,
  customer_email: "buyer@example.com", sourcing_request_id: "req-1", sourcing_attempt_id: "att-1", sourcing_attempt_option_id: "opt-1",
};
const offersBuilder = chainable({ data: OFFER, error: null });
const genericBuilder = chainable({ data: { public_token: "req-tok" }, error: null });
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: { from: (t: string) => (t === "sourcing_checkout_offers" ? offersBuilder : genericBuilder) },
}));

const sessionsCreate = vi.fn((..._a: unknown[]) => Promise.resolve({ id: "cs_1", url: "https://checkout.stripe.com/cs_1" }));
vi.mock("@/lib/stripe", () => ({
  stripe: {
    coupons: { create: vi.fn(() => Promise.resolve({ id: "coupon_1" })) },
    checkout: { sessions: { create: (...a: unknown[]) => sessionsCreate(...a) } },
    tax: { calculations: { create: vi.fn() } },
  },
}));

const { POST } = await import("@/app/api/sourcing/offer/[token]/pay/route");

beforeEach(() => sessionsCreate.mockClear());

describe("POST /api/sourcing/offer/[token]/pay", () => {
  it("creates a held, correctly tagged Stripe session and records it in the real column", async () => {
    const req = new NextRequest("http://localhost/api/sourcing/offer/tok/pay", {
      method: "POST",
      body: JSON.stringify({
        paymentMethod: "standard",
        shippingAddress: { name: "Buyer", line1: "1 Main St", city: "Portland", state: "OR", postal: "97201", country: "US" },
      }),
    });
    const res = await POST(req, { params: Promise.resolve({ token: "tok" }) });
    expect(res.status).toBe(200);

    const args = sessionsCreate.mock.calls[0][0] as { payment_intent_data?: { capture_method?: string }; metadata: Record<string, string> };
    expect(args.payment_intent_data?.capture_method).toBe("manual");
    expect(args.metadata).toMatchObject({ is_sourcing_offer_checkout: "true", capture_mode: "manual", sourcing_checkout_offer_id: "offer-1" });

    const update = (offersBuilder.update as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(update).toHaveProperty("stripe_checkout_session_id", "cs_1");
    expect(update).not.toHaveProperty("stripe_session_id");
  });
});
