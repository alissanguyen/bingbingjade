import { describe, it, expect, vi, beforeEach } from "vitest";
import { chainable, storageMock } from "../helpers/supabase-mock";
import { buildReminderDigest, buildReminderEmail } from "@/lib/authorization-reminders";

// Polishing (authorization_hold services) holds the customer's card at
// booking. The admin must hear about those holds before they lapse, and a
// hold that lapsed on Stripe must be recorded, not left looking "authorized".

const fromMock = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (...a: unknown[]) => fromMock(...a), storage: storageMock() } }));
const piRetrieve = vi.fn();
vi.mock("@/lib/stripe", () => ({
  stripe: { paymentIntents: { retrieve: (...a: unknown[]) => piRetrieve(...a), capture: vi.fn(), cancel: vi.fn() }, checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } } },
}));
vi.mock("@/lib/storage", () => ({ SERVICE_REQUEST_BUCKET: "b", resolveServiceAttachmentUrl: vi.fn() }));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/service-emails", () => ({
  sendServiceRequestReceivedEmail: vi.fn(() => Promise.resolve()),
  sendAdminNewServiceRequestEmail: vi.fn(() => Promise.resolve()),
  sendShippingInstructionsEmail: vi.fn(() => Promise.resolve()),
  sendAuthorizationReleasedServiceEmail: vi.fn(() => Promise.resolve()),
}));

const { reconcileServicePaymentIntent, handleServiceCheckoutCompleted } = await import("@/lib/service-requests");

beforeEach(() => { fromMock.mockReset(); piRetrieve.mockReset(); });

const NOW = Date.UTC(2026, 11, 24, 12);
const h = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

describe("daily reminder: service requests on hold", () => {
  it("lists held and lapsed service holds, linked to the service request admin page", () => {
    const { subject, html } = buildReminderEmail(buildReminderDigest([], NOW), "https://example.com", {
      services: [
        { id: "sr1", customer_name: "Mei", authorized_amount: 10320, authorization_expires_at: h(20), capture_status: "authorized", service: { name: "Standard Polishing" } },
        { id: "sr2", customer_name: "Lan", authorized_amount: 10320, authorization_expires_at: h(-5), capture_status: "authorization_expired", service: { name: "Standard Polishing" } },
      ],
    }, NOW);
    expect(subject).toBe("[Admin] Authorized payments: 1 service request on hold, 1 service hold lapsed");
    expect(html).toContain("Service requests on hold (2)");
    expect(html).toContain("https://example.com/admin/service-requests/sr1");
    expect(html).toContain("$103.20");
    expect(html).toMatch(/expires [^<]*\(&lt;24h\)/);
    expect(html).toContain("hold lapsed");
  });

  it("adds no service section when there are none", () => {
    const { html } = buildReminderEmail(buildReminderDigest([], NOW), "https://example.com", {}, NOW);
    expect(html).not.toContain("Service requests on hold");
  });
});

describe("reconcileServicePaymentIntent (payment_intent.canceled)", () => {
  it("flags a hold that lapsed on Stripe", async () => {
    const flip = chainable({ data: { id: "sr1" }, error: null });
    fromMock.mockReturnValueOnce(chainable({ data: { id: "sr1", capture_status: "authorized" }, error: null })).mockReturnValueOnce(flip);
    expect(await reconcileServicePaymentIntent({ id: "pi_1", status: "canceled", cancellation_reason: "automatic" } as never)).toBe(true);
    expect(flip.update).toHaveBeenCalledWith(expect.objectContaining({ capture_status: "authorization_expired", latest_stripe_status: "canceled" }));
    expect(flip.in).toHaveBeenCalledWith("capture_status", ["authorized", "authorization_pending"]);
  });

  it("leaves a request the admin already declined alone", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: { id: "sr1", capture_status: "authorization_canceled" }, error: null }));
    expect(await reconcileServicePaymentIntent({ id: "pi_1", status: "canceled", cancellation_reason: "requested_by_customer" } as never)).toBe(true);
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it("returns false for a PaymentIntent that isn't a service request's", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: null, error: null }));
    expect(await reconcileServicePaymentIntent({ id: "pi_x", status: "canceled" } as never)).toBe(false);
  });
});

describe("handleServiceCheckoutCompleted (authorization hold)", () => {
  it("records the method actually used and Stripe's own capture deadline", async () => {
    const captureBefore = Math.floor(Date.UTC(2026, 11, 30, 3) / 1000);
    piRetrieve.mockResolvedValue({
      id: "pi_1", status: "requires_capture", payment_method_types: ["klarna", "card"],
      latest_charge: { created: captureBefore - 7 * 86400, payment_method_details: { type: "card", card: { capture_before: captureBefore } } },
    });
    const service = { id: "svc", name: "Standard Polishing", workflow_mode: "authorization_hold" };
    const upd = chainable({ data: { id: "sr1", service }, error: null });
    fromMock
      .mockReturnValueOnce(chainable({ data: { id: "sr1", capture_status: null, price_cents: 10000, service }, error: null }))
      .mockReturnValueOnce(upd);
    await handleServiceCheckoutCompleted({ id: "cs_1", payment_intent: "pi_1", amount_total: 10320, metadata: { service_request_id: "sr1", capture_mode: "manual" } } as never);
    expect(piRetrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge"] });
    expect(upd.update).toHaveBeenCalledWith(expect.objectContaining({
      capture_status: "authorized",
      capture_payment_method: "card", // not "klarna", the first method offered
      authorization_expires_at: new Date(captureBefore * 1000).toISOString(),
    }));
  });
});
