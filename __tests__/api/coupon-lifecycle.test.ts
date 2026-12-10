/**
 * Coupon lifecycle regression tests: email sends/previews never touch the
 * expiration, emails show the persisted date, eligibility is enforced on the
 * server, expiration edits are audited and isolated, checkout refuses expired
 * coupons, and concurrent redemptions can't exceed usage limits.
 *
 * Runs against an in-memory fake of the coupon tables (helpers/coupon-db-fake)
 * so assertions are about resulting state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createFakeDb, couponRow, type FakeDb } from "../helpers/coupon-db-fake";

const h = vi.hoisted(() => ({ db: null as unknown as FakeDb, sent: [] as { kind: string; params: Record<string, unknown> }[] }));

vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: new Proxy({}, { get: (_t, k) => (h.db.client as Record<string | symbol, unknown>)[k] }),
}));
vi.mock("@/lib/approved-auth", () => ({
  getSessionUser: vi.fn(async () => ({ type: "admin" })),
  isAdmin: (s: { type?: string } | null) => s?.type === "admin",
}));
vi.mock("@/lib/discount-emails", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/discount-emails")>();
  return {
    ...real,
    // Builders stay real (so we can check rendered dates); senders are captured.
    sendCustomerCouponEmail: vi.fn(async (p: Record<string, unknown>) => { h.sent.push({ kind: "initial", params: p }); }),
    sendCustomerCouponReminderEmail: vi.fn(async (p: Record<string, unknown>) => {
      h.sent.push({ kind: p.reminderNumber === 2 ? "expiring_soon" : "reminder", params: p });
    }),
  };
});

import { POST as resendPOST } from "@/app/api/admin/coupons/[id]/resend/route";
import { POST as previewPOST } from "@/app/api/admin/coupons/preview/route";
import { PATCH as couponPATCH } from "@/app/api/admin/coupons/[id]/route";
import { POST as redeemPOST } from "@/app/api/admin/coupons/redeem/route";
import { sendCouponEmail, buildCouponEmail, loadCouponWithUsage } from "@/lib/coupon-lifecycle";
import { validateDiscount, commitDiscount } from "@/lib/discount";
import { getCouponEffectiveStatus, type CouponStatusInput } from "@/lib/coupon-status";

const NOW = new Date("2026-12-09T18:00:00.000Z");
const ORIGINAL_END = "2026-12-11T19:56:00.000Z";

function req(body: unknown) {
  return new Request("http://x", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) as never;
}
const ctx = (id = "coupon-1") => ({ params: Promise.resolve({ id }) });
const row = () => h.db.tables.coupon_campaigns[0] as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.sent = [];
  h.db = createFakeDb({ coupon_campaigns: [couponRow({ ends_at: ORIGINAL_END })] });
});
afterEach(() => vi.useRealTimers());

// ── Sending never changes the expiration ──────────────────────────────────────

describe("sending emails does not modify the expiration", () => {
  it.each([
    ["initial", "initial"],
    ["resend initial", "initial"],
    ["reminder", "reminder"],
    ["expiring-soon", "expiring_soon"],
    ["legacy reminder1", "reminder1"],
    ["legacy reminder2", "reminder2"],
  ])("%s", async (_label, type) => {
    const res = await resendPOST(req({ type }), ctx());
    expect(res.status).toBe(200);
    expect(row().ends_at).toBe(ORIGINAL_END);
    expect(row().active).toBe(true);
    // No write to coupon_campaigns ever included a validity field.
    for (const w of h.db.writes.filter((w) => w.table === "coupon_campaigns")) {
      expect(w.values).not.toHaveProperty("ends_at");
      expect(w.values).not.toHaveProperty("active");
      expect(w.values).not.toHaveProperty("starts_at");
    }
  });

  it("the delivered email carries the persisted expiration date (not now + 90 days)", async () => {
    await resendPOST(req({ type: "reminder" }), ctx());
    await resendPOST(req({ type: "initial" }), ctx());
    expect(h.sent).toHaveLength(2);
    for (const s of h.sent) expect((s.params.expiresAt as Date).toISOString()).toBe(ORIGINAL_END);
  });

  it("a coupon with no expiration sends a reminder without inventing one", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = null;
    await resendPOST(req({ type: "reminder1" }), ctx()); // legacy name: the old route faked now + 90 days here
    expect(h.sent[0].kind).toBe("reminder");
    expect(h.sent[0].params.expiresAt).toBeNull();
    expect(row().ends_at).toBeNull();
  });

  it("resending the initial email keeps the original first-sent date", async () => {
    const first = row().email_sent_at;
    await resendPOST(req({ type: "initial" }), ctx());
    expect(row().email_sent_at).toBe(first);
    expect(row().last_email_sent_at).toBe(NOW.toISOString());
    expect(row().last_email_type).toBe("initial");
  });

  it("tracks reminder and expiring-soon counts separately and audit-logs each send", async () => {
    await resendPOST(req({ type: "reminder" }), ctx());
    vi.setSystemTime(new Date(NOW.getTime() + 120_000));
    await resendPOST(req({ type: "expiring_soon" }), ctx());
    expect(row().reminder_email_count).toBe(1);
    expect(row().expiring_soon_email_count).toBe(1);
    expect(row().reminder1_sent_at).toBe(NOW.toISOString());
    const sends = h.db.tables.audit_logs.filter((a) => a.action === "coupon.email_sent");
    expect(sends.map((a) => (a.new_value as { type: string }).type)).toEqual(["reminder", "expiring_soon"]);
  });
});

// ── Previews ──────────────────────────────────────────────────────────────────

describe("previews", () => {
  it("previewing any email type writes nothing", async () => {
    for (const type of ["initial", "reminder", "expiring_soon"]) {
      const res = await previewPOST(req({ coupon_id: "coupon-1", type }));
      expect(res.status).toBe(200);
    }
    expect(h.db.writes).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it("preview and delivered email render the same persisted date (Pacific)", async () => {
    const res = await previewPOST(req({ coupon_id: "coupon-1", type: "expiring_soon" }));
    const body = await res.json();
    expect(body.expiresAt).toBe(ORIGINAL_END);
    expect(body.html).toContain("December 11, 2026");
    expect(body.html).not.toContain("March"); // the old now+90 bug rendered March 2027

    const coupon = (await loadCouponWithUsage("coupon-1"))!;
    expect(buildCouponEmail(coupon, "expiring_soon").html).toBe(body.html);
  });

  it("previews stay available for expired coupons and report they can't be sent", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = "2026-07-15T09:31:00.000Z";
    const res = await previewPOST(req({ coupon_id: "coupon-1", type: "reminder" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.html).toContain("July 15, 2026");
    expect(body.eligibility.allowed).toBe(false);
  });

  it("no-expiration coupon preview omits the expiration line", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = null;
    const body = await (await previewPOST(req({ coupon_id: "coupon-1", type: "initial" }))).json();
    expect(body.html).not.toContain("Valid until");
  });

  it("giveaway draft preview shows no expiration (giveaways never expire)", async () => {
    const body = await (await previewPOST(req({ purpose: "giveaway", discount_type: "fixed", discount_value: 20 }))).json();
    expect(body.expiresAt).toBeNull();
    expect(body.html).not.toContain("Valid until");
  });
});

// ── Eligibility on the server ─────────────────────────────────────────────────

describe("email eligibility is enforced server-side", () => {
  it("expired coupons can't receive a misleading active-coupon reminder", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = "2026-07-15T09:31:00.000Z";
    const res = await resendPOST(req({ type: "reminder" }), ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("This coupon expired on July 15, 2026. Extend its expiration date before sending another email.");
    expect(h.sent).toHaveLength(0);
    expect(row().ends_at).toBe("2026-07-15T09:31:00.000Z"); // not silently extended
    expect(row().active).toBe(true); // not silently changed
  });

  it("inactive and fully redeemed coupons are refused", async () => {
    h.db.tables.coupon_campaigns[0].active = false;
    expect((await resendPOST(req({ type: "initial" }), ctx())).status).toBe(409);
    h.db.tables.coupon_campaigns[0].active = true;
    h.db.tables.coupon_redemptions.push({ id: "r1", campaign_id: "coupon-1", customer_email: "buyer@example.com", status: "confirmed" });
    expect((await resendPOST(req({ type: "reminder" }), ctx())).status).toBe(409);
    expect(h.sent).toHaveLength(0);
  });

  it("concurrent / double-click sends deliver exactly one email", async () => {
    const results = await Promise.all([
      sendCouponEmail("coupon-1", "reminder", { actor: "admin" }),
      sendCouponEmail("coupon-1", "reminder", { actor: "admin" }),
      sendCouponEmail("coupon-1", "reminder", { actor: "admin" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(row().email_send_lock_until).toBeNull(); // released after the winner finished
  });
});

// ── Manual expiration edits ───────────────────────────────────────────────────

describe("manual expiration management", () => {
  it("extending an expired coupon restores eligibility when everything else is satisfied", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = "2026-07-15T09:31:00.000Z";
    const res = await couponPATCH(req({ ends_on: "2027-01-08" }), ctx());
    expect(res.status).toBe(200);
    expect(row().ends_at).toBe("2027-01-09T07:59:59.999Z"); // end of Jan 8, Pacific
    expect(getCouponEffectiveStatus({ ...(row() as unknown as CouponStatusInput), redemption_count: 0 }, NOW)).toBe("active");
    expect((await resendPOST(req({ type: "reminder" }), ctx())).status).toBe(200);
  });

  it("manual deactivation stays in effect after an extension", async () => {
    Object.assign(h.db.tables.coupon_campaigns[0], { ends_at: "2026-07-15T09:31:00.000Z", active: false });
    await couponPATCH(req({ ends_on: "2027-01-08" }), ctx());
    expect(row().active).toBe(false);
    expect(getCouponEffectiveStatus({ ...(row() as unknown as CouponStatusInput), redemption_count: 0 }, NOW)).toBe("inactive");
    expect((await validateDiscount({ customerEmail: "buyer@example.com", discountCode: "5YUFRXQ8", subtotalCents: 50000 })).valid).toBe(false);
  });

  it("extending does not reset redemptions, discount, limits or customer", async () => {
    h.db.tables.coupon_redemptions.push({ id: "r1", campaign_id: "coupon-1", customer_email: "buyer@example.com", status: "confirmed" });
    const before = { ...row() };
    await couponPATCH(req({ ends_on: "2027-02-01" }), ctx());
    for (const k of ["discount_type", "discount_value", "max_total_redemptions", "max_redemptions_per_customer", "customer_email", "active", "code"]) {
      expect(row()[k]).toEqual(before[k]);
    }
    expect(h.db.tables.coupon_redemptions).toHaveLength(1);
    expect(getCouponEffectiveStatus({ ...(row() as unknown as CouponStatusInput), redemption_count: 1 }, NOW)).toBe("redeemed");
  });

  it("records previous value, new value, time and actor for each change; removing expiration is audited too", async () => {
    await couponPATCH(req({ ends_on: "2027-01-08", expiration_reason: "Extend 30 days" }), ctx());
    await couponPATCH(req({ ends_at: null }), ctx());
    const changes = h.db.tables.audit_logs.filter((a) => String(a.action).startsWith("coupon.expiration"));
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({
      action: "coupon.expiration_changed",
      actor_user_id: "admin",
      previous_value: { ends_at: ORIGINAL_END },
      new_value: { ends_at: "2027-01-09T07:59:59.999Z" },
    });
    expect(changes[0].metadata).toMatchObject({ reason: "Extend 30 days" });
    expect(changes[1]).toMatchObject({ action: "coupon.expiration_removed", new_value: { ends_at: null } });
    expect(row().ends_at).toBeNull();
  });

  it("activating / deactivating never touches the expiration", async () => {
    await couponPATCH(req({ active: false }), ctx());
    await couponPATCH(req({ active: true }), ctx());
    expect(row().ends_at).toBe(ORIGINAL_END);
    expect(h.db.tables.audit_logs.filter((a) => String(a.action).startsWith("coupon.expiration"))).toHaveLength(0);
  });
});

// ── Checkout ──────────────────────────────────────────────────────────────────

describe("checkout validation (validateDiscount)", () => {
  const checkout = (code = "5YUFRXQ8", email: string | null = "buyer@example.com") =>
    validateDiscount({ customerEmail: email, discountCode: code, subtotalCents: 50000 });

  it("an expired coupon can't be redeemed even though active = true", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = "2026-12-01T00:00:00.000Z";
    const r = await checkout();
    expect(r).toEqual({ valid: false, error: "This discount code has expired." });
  });

  it("a coupon with no expiration stays valid", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = null;
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    expect((await checkout()).valid).toBe(true);
  });

  it("a fully redeemed coupon can't be reused", async () => {
    h.db.tables.coupon_redemptions.push({ id: "r1", campaign_id: "coupon-1", customer_email: "someone@else.com", status: "confirmed" });
    expect(await checkout()).toEqual({ valid: false, error: "This discount code has reached its usage limit." });
  });

  it("cancelled redemptions don't count toward the limit", async () => {
    h.db.tables.coupon_redemptions.push({ id: "r1", campaign_id: "coupon-1", customer_email: "someone@else.com", status: "cancelled" });
    expect((await checkout()).valid).toBe(true);
  });

  it("existing restrictions still apply: new-customers-only, minimum order, per-customer limit", async () => {
    Object.assign(h.db.tables.coupon_campaigns[0], { new_customers_only: true, max_total_redemptions: null });
    h.db.tables.customers = [{ id: "c1", customer_email: "buyer@example.com", paid_order_count: 2 }];
    expect((await checkout()).valid).toBe(false);

    Object.assign(h.db.tables.coupon_campaigns[0], { new_customers_only: false, minimum_order_amount: 1000 });
    expect(await checkout()).toMatchObject({ valid: false, error: expect.stringMatching(/minimum order/) });

    Object.assign(h.db.tables.coupon_campaigns[0], { minimum_order_amount: null });
    h.db.tables.coupon_redemptions.push({ id: "r1", campaign_id: "coupon-1", customer_email: "buyer@example.com", status: "confirmed" });
    expect(await checkout()).toEqual({ valid: false, error: "You have already used this discount code." });
  });

  it("inactive and scheduled coupons are refused with their existing messages", async () => {
    h.db.tables.coupon_campaigns[0].active = false;
    expect(await checkout()).toEqual({ valid: false, error: "This discount code is no longer active." });
    Object.assign(h.db.tables.coupon_campaigns[0], { active: true, starts_at: "2026-12-20T00:00:00Z" });
    expect(await checkout()).toEqual({ valid: false, error: "This discount code is not yet active." });
  });
});

// ── Redemption concurrency ────────────────────────────────────────────────────

describe("redemptions can't exceed usage limits", () => {
  it("concurrent manual redemptions of a single-use coupon: exactly one succeeds", async () => {
    const results = await Promise.all(
      ["a@x.com", "b@x.com", "c@x.com"].map((e) => redeemPOST(req({ code: "5YUFRXQ8", customerEmail: e }))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(h.db.tables.coupon_redemptions.filter((r) => r.status !== "cancelled")).toHaveLength(1);
  });

  it("manual redemption of an expired coupon is refused", async () => {
    h.db.tables.coupon_campaigns[0].ends_at = "2026-07-15T09:31:00.000Z";
    const res = await redeemPOST(req({ code: "5YUFRXQ8", customerEmail: "a@x.com" }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/expired on July 15, 2026/);
    expect(h.db.tables.coupon_redemptions).toHaveLength(0);
  });

  it("a paid order's redemption is still recorded (never lose a completed order)", async () => {
    const r = await commitDiscount({
      source: "campaign", customerEmail: "buyer@example.com", customerId: null,
      orderId: "order-1", discountAmountCents: 2000, campaignId: "coupon-1",
    });
    expect(r.couponRedemptionId).toBeTruthy();
    expect(h.db.tables.coupon_redemptions[0]).toMatchObject({ order_id: "order-1", status: "confirmed" });
  });

  it("the DB function serializes on the campaign row and checks both limits", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync("supabase/migration_137.sql", "utf8");
    expect(sql).toMatch(/FOR UPDATE/);
    expect(sql).toMatch(/COUPON_LIMIT_REACHED/);
    expect(sql).toMatch(/COUPON_CUSTOMER_LIMIT_REACHED/);
  });
});
