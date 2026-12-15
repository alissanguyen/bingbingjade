import { beforeEach, describe, expect, it, vi } from "vitest";

// Each table returns its rows; filters are ignored except what the code relies on.
let tables: Record<string, unknown[]>;
let fail: string | null;
const q = (t: string) => {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "gt", "order", "limit"]) b[m] = () => b;
  b.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
    Promise.resolve(fail === t ? { data: null, error: { message: "boom" } } : { data: tables[t] ?? [], error: null }).then(ok, ko);
  return b;
};
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: string) => q(t) } }));
let admin = true;
vi.mock("@/lib/approved-auth", () => ({ requireAdminSession: async () => admin }));

import { creditHistory, listReferrals } from "@/lib/referral-admin";
import { GET } from "@/app/api/admin/referrals/route";

const ref = (email: string) => ({ id: "r1", status: "rewarded", referral_code: "CODE1234", referrer_customer_id: "sandy", referred_customer_email: email,
  referred_order_id: "o1", discount_amount_cents: 2000, credited_at: "2026-07-01T00:00:00Z", created_at: "2026-05-21T00:00:00Z" });

beforeEach(() => {
  admin = true; fail = null;
  tables = {
    referrals: [ref("friend@x.com")],
    orders: [{ id: "o1", order_number: "BBJ-1263", order_status: "delivered", amount_total: 203842, currency: "usd", customer_id: "friend" }],
    customers: [{ id: "sandy", customer_name: "Sandy", customer_email: "sandy@x.com" }, { id: "friend", customer_name: "Friend", customer_email: "friend@x.com" }],
    store_credit_ledger: [{ referral_id: "r1", amount: "50.00" }],
  };
});

describe("referral rewards", () => {
  it("shows who was referred, on which order, and the reward paid", async () => {
    const [r] = await listReferrals();
    expect(r).toMatchObject({
      referrer: { customer_id: "sandy", name: "Sandy" },
      referred: { customer_id: "friend", name: "Friend", email: "friend@x.com" },
      order: { id: "o1", order_number: "BBJ-1263" },
      reward_usd: 50, discount_cents: 2000, self_referral: false,
    });
  });

  it("flags a referrer who used their own code", async () => {
    tables.referrals = [ref("sandy@x.com")];
    tables.orders = [{ ...(tables.orders[0] as object), customer_id: "sandy" }];
    expect((await listReferrals())[0]).toMatchObject({ referred: { customer_id: "sandy" }, self_referral: true });
  });

  it("keeps a referred email with no customer record", async () => {
    tables.referrals = [{ ...ref("new@x.com"), referred_order_id: null }];
    expect((await listReferrals())[0]).toMatchObject({ referred: { customer_id: null, email: "new@x.com" }, order: null, reward_usd: 50 });
  });

  it("ties each balance change to its order and referred customer", async () => {
    tables.store_credit_ledger = [{ id: "l1", type: "referral_reward", amount: "50.00", notes: null, created_at: "2026-07-01T00:00:00Z", order_id: "o1", referral_id: "r1", }];
    const [h] = await creditHistory("sandy");
    expect(h).toMatchObject({ amount_usd: 50, order: { order_number: "BBJ-1263" }, referred: { name: "Friend" } });
  });
});

describe("GET /api/admin/referrals", () => {
  it("is admin only", async () => {
    admin = false;
    expect((await GET()).status).toBe(401);
  });
  it("hides database errors", async () => {
    fail = "referrals";
    const res = await GET();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("boom");
  });
});
