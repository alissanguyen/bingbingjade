import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Route modules build a Stripe/Resend client at load time.
process.env.STRIPE_SECRET_KEY ||= "sk_test_dummy";
process.env.RESEND_API_KEY ||= "re_dummy";

// Any database access from a refused request is a failure: the gate must run first.
const dbTouched = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: new Proxy({}, { get: () => { dbTouched(); throw new Error("database reached"); } }),
}));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));

let mockSession: unknown = null;
vi.mock("@/lib/approved-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/approved-auth")>();
  return { ...actual, getSessionUser: () => Promise.resolve(mockSession) };
});

const contributor = {
  type: "approved",
  user: { id: "emp1", role: "catalog_contributor", email: "e@x.com", full_name: "E", access_level: "standard", session_version: 1 },
};

const req = (path: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
  });
const ctx = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) };

beforeEach(() => {
  dbTouched.mockReset();
  mockSession = contributor;
});

// Catalog contributors work only in /employee. These routes accepted any staff
// session, so a contributor could read every customer, order and store-credit
// code (store-credit codes are spendable) or create customers.
describe("admin APIs refuse catalog contributors", () => {
  const cases: [string, () => Promise<Response>][] = [
    ["GET /api/admin/customers", async () => (await import("@/app/api/admin/customers/route")).GET(req("/api/admin/customers"))],
    ["GET /api/admin/orders", async () => (await import("@/app/api/admin/orders/route")).GET(req("/api/admin/orders"))],
    ["GET /api/admin/orders/[id]", async () => (await import("@/app/api/admin/orders/[id]/route")).GET(req("/api/admin/orders/x"), ctx)],
    ["GET /api/admin/store-credits", async () => (await import("@/app/api/admin/store-credits/route")).GET(req("/api/admin/store-credits"))],
    ["GET /api/admin/store-credits/[id]", async () => (await import("@/app/api/admin/store-credits/[id]/route")).GET(req("/api/admin/store-credits/x"), ctx)],
    ["GET /api/admin/coupons/available", async () => (await import("@/app/api/admin/coupons/available/route")).GET(req("/api/admin/coupons/available?email=a@b.co"))],
    ["POST /api/admin/create-customer", async () => (await import("@/app/api/admin/create-customer/route")).POST(req("/api/admin/create-customer", "POST", { name: "A", email: "a@b.co" }))],
  ];

  for (const [name, run] of cases) {
    it(`${name} → 401 without touching the database`, async () => {
      const res = await run();
      expect(res.status).toBe(401);
      expect(dbTouched).not.toHaveBeenCalled();
    });
  }
});

describe("partners keep their access", () => {
  it("GET /api/admin/customers lets a partner through to the query", async () => {
    mockSession = { type: "approved", user: { ...contributor.user, id: "p1", role: "partner" } };
    const { GET } = await import("@/app/api/admin/customers/route");
    await GET(req("/api/admin/customers")).catch(() => null);
    expect(dbTouched).toHaveBeenCalled();
  });
});
