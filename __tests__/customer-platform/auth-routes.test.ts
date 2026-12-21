import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── Mocks: every external effect is stubbed; nothing touches Supabase/Resend ──
const state = vi.hoisted(() => ({
  enabled: true,
  rate: true as boolean | "error",
  send: { ok: true } as { ok: true } | { ok: false; reason: "rate_limited" | "delivery_failed" },
  verify: { ok: true, authUserId: "u-1", email: "mai@example.com" } as
    | { ok: true; authUserId: string; email: string }
    | { ok: false; reason: "invalid" | "expired" | "rate_limited" | "unavailable" },
  link: { status: "ok", customerId: "c-1", created: false, activated: true, ordersLinked: 2, storeCreditsLinked: 0, reviewsOpened: 0 } as Record<string, unknown>,
  sessions: 0,
  engagement: [] as unknown[],
  sentTo: [] as string[],
  restricted: false,
  testEmails: new Set<string>(),
  testCustomers: new Set<string>(),
}));

vi.mock("@/lib/customer-platform/flags", () => ({
  customerAccountsEnabled: () => state.enabled,
  historicalLinkingEnabled: () => true,
  engagementTrackingEnabled: () => false,
}));
vi.mock("@/lib/customer-platform/rate-limit", () => ({
  OTP_RESEND_COOLDOWN_SECONDS: 60,
  OTP_SEND_RULES: { perIpHour: { bucket: "a", windowSeconds: 3600, max: 20 }, perEmailBurst: { bucket: "b", windowSeconds: 60, max: 1 }, perEmailHour: { bucket: "c", windowSeconds: 3600, max: 5 } },
  OTP_VERIFY_RULES: { perIp: { bucket: "d", windowSeconds: 3600, max: 60 }, perEmail: { bucket: "e", windowSeconds: 900, max: 10 } },
  clientIp: () => "203.0.113.1",
  hashIdentifier: (k: string, v: string) => `${k}:${v.length}`,
  consumeRate: async () => state.rate,
}));
vi.mock("@/lib/customer-platform/otp", () => ({
  sendEmailOtp: async (email: string) => { state.sentTo.push(email); return state.send; },
  verifyEmailOtp: async () => state.verify,
}));
vi.mock("@/lib/customer-platform/link", () => ({ linkCustomerAccount: async () => state.link }));
vi.mock("@/lib/customer-platform/session", () => ({ createCustomerSession: async () => { state.sessions++; } }));
vi.mock("@/lib/test-environment", () => ({ isSharedDataTestDeployment: () => state.restricted }));
vi.mock("@/lib/customer-platform/test-accounts", () => ({
  isTestAccountEmail: async (e: string) => state.testEmails.has(e),
  isTestCustomer: async (id: string) => state.testCustomers.has(id),
}));
vi.mock("@/lib/engagement/server", () => ({ recordServerEngagementEvent: async (e: unknown) => { state.engagement.push(e); } }));

import { POST as requestCode } from "@/app/api/customer-auth/request-code/route";
import { POST as verifyCode } from "@/app/api/customer-auth/verify-code/route";

const req = (path: string, body: unknown, origin = "https://shop.test") =>
  new NextRequest(`https://shop.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "shop.test", ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  state.enabled = true;
  state.rate = true;
  state.send = { ok: true };
  state.verify = { ok: true, authUserId: "u-1", email: "mai@example.com" };
  state.link = { status: "ok", customerId: "c-1", created: false, activated: true, ordersLinked: 2, storeCreditsLinked: 0, reviewsOpened: 0 };
  state.sessions = 0;
  state.engagement = [];
  state.sentTo = [];
  state.restricted = false;
  state.testEmails = new Set();
  state.testCustomers = new Set();
});

describe("test deployment (Preview, shared production data): designated test accounts only", () => {
  it("does not email or sign in a genuine customer", async () => {
    state.restricted = true;
    const res = await requestCode(req("/api/customer-auth/request-code", { email: "real@example.com" }));
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("test_accounts_only");
    expect(state.sentTo).toEqual([]);
    const v = await verifyCode(req("/api/customer-auth/verify-code", { email: "real@example.com", code: "123456" }));
    expect(v.status).toBe(403);
    expect(state.sessions).toBe(0);
  });

  it("allows a designated test account end to end", async () => {
    state.restricted = true;
    state.testEmails.add("mai@example.com");
    state.testCustomers.add("c-1");
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "mai@example.com" }))).status).toBe(200);
    expect(state.sentTo).toEqual(["mai@example.com"]);
    expect((await verifyCode(req("/api/customer-auth/verify-code", { email: "mai@example.com", code: "123456" }))).status).toBe(200);
    expect(state.sessions).toBe(1);
  });

  it("refuses a session when the linked record is not itself a test account", async () => {
    state.restricted = true;
    state.testEmails.add("mai@example.com"); // address check passes…
    // …but linking resolved to c-1, which is not designated
    const v = await verifyCode(req("/api/customer-auth/verify-code", { email: "mai@example.com", code: "123456" }));
    expect(v.status).toBe(403);
    expect(state.sessions).toBe(0);
  });

  it("production is unchanged: any address may request a code", async () => {
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "real@example.com" }))).status).toBe(200);
  });
});

describe("POST /api/customer-auth/request-code", () => {
  it("returns 404 when accounts are disabled", async () => {
    state.enabled = false;
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "a@b.com" }))).status).toBe(404);
  });

  it("refuses cross-site requests", async () => {
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "a@b.com" }, "https://evil.test"))).status).toBe(403);
  });

  it("gives an identical response for any valid address (no account enumeration)", async () => {
    const a = await (await requestCode(req("/api/customer-auth/request-code", { email: "existing@example.com" }))).json();
    const b = await (await requestCode(req("/api/customer-auth/request-code", { email: "brand-new@example.com" }))).json();
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toMatch(/exist|new customer|not found|register/i);
  });

  it("normalizes the email before sending", async () => {
    await requestCode(req("/api/customer-auth/request-code", { email: "  Mai@Example.COM " }));
    expect(state.sentTo).toEqual(["mai@example.com"]);
  });

  it("rate limits with Retry-After", async () => {
    state.rate = false;
    const res = await requestCode(req("/api/customer-auth/request-code", { email: "a@b.com" }));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(state.sentTo).toEqual([]);
  });

  it("fails closed when the limiter is unavailable", async () => {
    state.rate = "error";
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "a@b.com" }))).status).toBe(503);
    expect(state.sentTo).toEqual([]);
  });

  it("rejects invalid email", async () => {
    expect((await requestCode(req("/api/customer-auth/request-code", { email: "nope" }))).status).toBe(400);
  });

  it("is never cached", async () => {
    const res = await requestCode(req("/api/customer-auth/request-code", { email: "a@b.com" }));
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });
});

describe("POST /api/customer-auth/verify-code", () => {
  const body = { email: "mai@example.com", code: "123456", next: "/account/orders" };

  it("signs in, records activation once, and returns a safe redirect", async () => {
    const res = await verifyCode(req("/api/customer-auth/verify-code", body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, redirectTo: "/account/orders", firstVisit: true });
    expect(state.sessions).toBe(1);
    expect(state.engagement).toHaveLength(1);
  });

  it("sanitizes a malicious next parameter", async () => {
    const res = await verifyCode(req("/api/customer-auth/verify-code", { ...body, next: "https://evil.example/" }));
    expect((await res.json()).redirectTo).toBe("/account");
  });

  it.each([
    ["invalid", 400],
    ["expired", 400],
    ["rate_limited", 429],
    ["unavailable", 503],
  ] as const)("maps OTP failure %s → %i without creating a session", async (reason, status) => {
    state.verify = { ok: false, reason };
    const res = await verifyCode(req("/api/customer-auth/verify-code", body));
    expect(res.status).toBe(status);
    expect(state.sessions).toBe(0);
  });

  it.each(["closed", "restricted", "conflict"])("refuses %s accounts with a support message", async (status) => {
    state.link = { status };
    const res = await verifyCode(req("/api/customer-auth/verify-code", body));
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("needs_support");
    expect(state.sessions).toBe(0);
  });

  it("returning customers are not re-counted as activations", async () => {
    state.link = { ...state.link, activated: false };
    const res = await verifyCode(req("/api/customer-auth/verify-code", body));
    expect((await res.json()).firstVisit).toBe(false);
    expect(state.engagement).toHaveLength(0);
  });

  it("rejects malformed codes before calling the provider", async () => {
    expect((await verifyCode(req("/api/customer-auth/verify-code", { ...body, code: "12ab56" }))).status).toBe(400);
  });

  it("rate limits verification attempts", async () => {
    state.rate = false;
    expect((await verifyCode(req("/api/customer-auth/verify-code", body))).status).toBe(429);
    expect(state.sessions).toBe(0);
  });
});
