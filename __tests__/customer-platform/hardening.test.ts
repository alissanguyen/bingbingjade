import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// ── Fake service-role client (records filters, answers per table) ───────────
type Filter = [string, ...unknown[]];
type Resolver = (table: string, filters: Filter[]) => { data: unknown; error: unknown };
let resolver: Resolver = () => ({ data: null, error: null });
const calls: { table: string; filters: Filter[] }[] = [];

function query(table: string) {
  const filters: Filter[] = [];
  calls.push({ table, filters });
  const run = () => Promise.resolve(resolver(table, filters));
  const b: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => run().then(res, rej);
        if (prop === "maybeSingle" || prop === "single") return run;
        return (...args: unknown[]) => {
          filters.push([prop, ...args]);
          return b;
        };
      },
    },
  );
  return b;
}

vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: string) => query(t), rpc: () => Promise.resolve({ data: null, error: null }) } }));
vi.mock("@/lib/coupon-lifecycle", () => ({
  getRedemptionCounts: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, id === "cB" ? 1 : 0])),
  couponDiscountLabel: () => "$20 off",
}));

import { classifyDuplicateGroup, escapeLike, type DuplicateRecord } from "@/lib/customer-platform/admin";
import { formatDimensions, getCustomerCoupons, otherEmailThan } from "@/lib/customer-platform/account-data";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8");

// ── Identity conflicts ──────────────────────────────────────────────────────
describe("classifyDuplicateGroup (admin review aid; never merges)", () => {
  const rec = (patch: Partial<DuplicateRecord>): DuplicateRecord => ({
    id: "x", name: "Mai Tran", email: "mai@x.test", createdAt: "2025-01-01T00:00:00Z", eligibleOrders: 1, legacyCreditUsd: 0, linked: false, ...patch,
  });
  it("same name, differing only in email formatting → formatting duplicate", () => {
    const a = classifyDuplicateGroup([rec({ id: "a", linked: true }), rec({ id: "b", email: " MAI@x.test", name: "mai  tran" })]);
    expect(a.classification).toBe("formatting_only");
  });
  it("blank names do not create a conflict", () => {
    expect(classifyDuplicateGroup([rec({ id: "a" }), rec({ id: "b", name: "" })]).classification).toBe("formatting_only");
  });
  it("different names → possible shared or reassigned mailbox", () => {
    const a = classifyDuplicateGroup([rec({ id: "a" }), rec({ id: "b", name: "Linh Pham" })]);
    expect(a.classification).toBe("possible_shared_email");
    expect(a.label).toMatch(/Confirm with the customer/);
  });
  it("the identity SQL never moves orders that belong to another customer", () => {
    const sql = read("supabase/migration_146.sql");
    const fn = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.customer_account_link"), sql.indexOf("-- Service-role only."));
    // Orders are only ever attached where customer_id IS NULL.
    const updates = [...fn.matchAll(/UPDATE public\.orders[\s\S]*?;/g)].map((m) => m[0]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("customer_id IS NULL");
    // Store credits likewise only where unlinked; no balance/status/expiry write.
    const sc = fn.slice(fn.indexOf("UPDATE public.store_credits"), fn.indexOf("GET DIAGNOSTICS v_credits_linked"));
    expect(sc).toContain("customer_id IS NULL");
    expect(sc).not.toMatch(/remaining_amount_cents|status\s*=|expires_at\s*=/);
    // No DELETE anywhere in the linking function.
    expect(fn).not.toMatch(/\bDELETE\b/);
  });
});

// ── Coupons after an approved email change ──────────────────────────────────
describe("getCustomerCoupons — coupons follow the permanent customer id", () => {
  const coupon = (id: string, email: string, extra: Record<string, unknown> = {}) => ({
    id, code: id.toUpperCase(), name: "Offer", customer_email: email, discount_type: "fixed", discount_value: 20, active: true,
    starts_at: null, ends_at: "2099-01-01T00:00:00Z", max_total_redemptions: null, max_redemptions_per_customer: 1,
    minimum_order_amount: null, new_customers_only: false, coupon_purpose: "thank_you", created_at: "2026-06-01T00:00:00Z", ...extra,
  });

  beforeEach(() => {
    calls.length = 0;
  });

  it("shows coupons issued to the previous verified email, labelled, with that email's redemptions counted", async () => {
    resolver = (table, filters) => {
      if (table === "coupon_campaigns" && filters.some((f) => f[0] === "in" && f[1] === "customer_email")) return { data: [coupon("cA", "new@x.test")], error: null };
      if (table === "coupon_campaigns" && filters.some((f) => f[0] === "eq" && f[1] === "customer_id")) return { data: [coupon("cA", "new@x.test"), coupon("cB", "old@x.test")], error: null };
      if (table === "coupon_redemptions") return { data: [{ campaign_id: "cB" }], error: null };
      if (table === "customers") return { data: { paid_order_count: 1 }, error: null };
      return { data: null, error: null };
    };
    const { coupons } = await getCustomerCoupons({ id: "cust-1", email: "new@x.test" });
    expect(coupons.map((c) => c.id).sort()).toEqual(["cA", "cB"]);
    const b = coupons.find((c) => c.id === "cB")!;
    expect(b.issuedToEmail).toBe("old@x.test");
    expect(b.remainingUses).toBe(0); // used once under the old email, limit 1
    expect(b.expiresAt).toBe("2099-01-01T00:00:00Z"); // original dates shown as stored
    expect(coupons.find((c) => c.id === "cA")!.issuedToEmail).toBeNull();
    const red = calls.find((c) => c.table === "coupon_redemptions")!;
    const inEmails = red.filters.find((f) => f[0] === "in" && f[1] === "customer_email")![2] as string[];
    expect(inEmails.sort()).toEqual(["new@x.test", "old@x.test"]);
  });

  it("before migration 148 (no customer_id column) falls back to email matching only", async () => {
    resolver = (table, filters) => {
      if (table === "coupon_campaigns" && filters.some((f) => f[0] === "eq" && f[1] === "customer_id")) return { data: null, error: { code: "42703" } };
      if (table === "coupon_campaigns") return { data: [coupon("cA", "new@x.test")], error: null };
      return { data: null, error: null };
    };
    const { coupons } = await getCustomerCoupons({ id: "cust-1", email: "new@x.test" });
    expect(coupons.map((c) => c.id)).toEqual(["cA"]);
  });

  it("never writes", async () => {
    resolver = () => ({ data: [], error: null });
    await getCustomerCoupons({ id: "cust-1", email: "new@x.test" });
    for (const c of calls) expect(c.filters.map((f) => f[0])).not.toContain("update");
    for (const c of calls) expect(c.filters.map((f) => f[0])).not.toContain("insert");
  });

  it("otherEmailThan ignores case and whitespace differences", () => {
    expect(otherEmailThan(" New@X.test ", "new@x.test")).toBeNull();
    expect(otherEmailThan("old@x.test", "new@x.test")).toBe("old@x.test");
    expect(otherEmailThan(null, "new@x.test")).toBeNull();
  });

  it("email change links previous-email offers by owner id only (never moves, never rewrites)", () => {
    const src = read("lib/customer-platform/admin.ts");
    const start = src.indexOf("async function linkPreviousEmailOffers");
    const fn = src.slice(start, src.indexOf("\n}\n", start));
    expect(fn).toContain('.update({ customer_id: customerId })');
    expect((fn.match(/\.is\("customer_id", null\)/g) ?? []).length).toBe(2);
    expect(fn).not.toMatch(/customer_email:|ends_at|expires_at|remaining_amount_cents|discount_value/);
  });
});

describe("escapeLike", () => {
  it("escapes LIKE wildcards so ilike is a case-insensitive equality", () => {
    expect(escapeLike("a_b%c\\d@x.test")).toBe("a\\_b\\%c\\\\d@x.test");
  });
});

// ── Collection snapshots ────────────────────────────────────────────────────
describe("formatDimensions", () => {
  it("formats recorded measurements like the product page", () => {
    expect(formatDimensions([58, 12.5, 8], false)).toBe("58 × 12.5 × 8 mm (size × width × thickness)");
    expect(formatDimensions([60, 55, null, 8], true)).toBe("60 × 55 × — × 8 mm (long dia × short dia × width × thickness)");
  });
  it("never invents data", () => {
    expect(formatDimensions(null, false)).toBeNull();
    expect(formatDimensions([null, null], false)).toBeNull();
    expect(formatDimensions("58mm", false)).toBeNull();
  });
});

// ── Public API key hardening (migration 148) ────────────────────────────────
const EXPOSED_IN_PRODUCTION = [
  "approved_users", "email_subscribers", "coupon_campaigns", "coupon_redemptions", "referrals", "store_credit_ledger",
  "shipments", "shipment_items", "shipment_events", "sourcing_requests", "sourcing_attempts", "sourcing_attempt_options",
  "sourcing_credit_ledger", "token_requests",
];
const ANON_ALLOWED_TABLES = ["products", "product_options", "campaign_events", "campaign_event_products"];

describe("migration 148", () => {
  const sql = read("supabase/migration_148.sql");
  it.each(EXPOSED_IN_PRODUCTION)("locks %s", (t) => expect(sql).toContain(`'${t}'`));
  it("never locks a table the storefront reads with the public key", () => {
    const list = sql.slice(sql.indexOf("FOREACH t IN ARRAY ARRAY["), sql.indexOf("] LOOP"));
    for (const t of ANON_ALLOWED_TABLES) expect(list).not.toContain(`'${t}'`);
  });
  it("revokes public EXECUTE on every SECURITY DEFINER function in public", () => {
    expect(sql).toMatch(/p\.prosecdef/);
    expect(sql).toContain("REVOKE ALL ON FUNCTION %s FROM PUBLIC");
    expect(sql).toContain("REVOKE ALL ON FUNCTION %s FROM anon, authenticated");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION %s TO service_role");
  });
  it("public review columns exclude internal ids", () => {
    const grant = sql.slice(sql.indexOf("GRANT SELECT (id, order_number"), sql.indexOf("ON public.reviews TO anon"));
    expect(grant).not.toMatch(/order_id|customer_id/);
    expect(grant).toMatch(/is_approved/); // needed by the review_images public policy
  });
  it("purchase-snapshot images count as referenced (never deleted by image cleanup)", () => {
    const fn = sql.slice(sql.indexOf("FUNCTION public.image_path_is_referenced"), sql.indexOf("REVOKE ALL ON FUNCTION public.image_path_is_referenced"));
    expect(fn).toContain("public.order_items");
    expect(fn).toContain("product_snapshot->'images' ? p_path");
  });
  it("snapshot allowlist has no prices, costs or internal stock fields", () => {
    const fn = sql.slice(sql.indexOf("FUNCTION public._customer_product_snapshot"), sql.indexOf("REVOKE ALL ON FUNCTION public._customer_product_snapshot"));
    expect(fn).not.toMatch(/'(inventory_type|[a-z_]*price[a-z_]*|[a-z_]*cost[a-z_]*|vendor_id|sourcing_notes)'/);
    for (const k of ["'name'", "'images'", "'category'", "'color'", "'tier'", "'size_mm'", "'size_detailed'", "'wrist_size'"]) expect(fn).toContain(k);
  });
  it("is additive: no DELETE / UPDATE / DROP TABLE / DROP COLUMN", () => {
    const body = sql.replace(/--.*$/gm, "");
    expect(body).not.toMatch(/\bDELETE\s+FROM\b|\bUPDATE\s+public\.|\bDROP\s+TABLE\b|\bDROP\s+COLUMN\b|\bTRUNCATE\b/i);
  });
});

describe("migration 149", () => {
  const sql = read("supabase/migration_149.sql");
  it("locks site_banners (RLS on, public grants revoked) and changes no rows", () => {
    expect(sql).toContain("ALTER TABLE public.site_banners ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON public.site_banners FROM anon, authenticated");
    expect(sql.replace(/--.*$/gm, "")).not.toMatch(/\bUPDATE\s|\bDELETE\s|\bINSERT\s|\bDROP\s/i);
  });
  it("no browser code reads site_banners with the public key", () => {
    for (const f of ["app/api/banner/route.ts", "app/api/admin/banner/route.ts"]) expect(read(f)).toContain("supabaseAdmin");
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("the public (anon) client only touches storefront tables", () => {
  const files = ["app", "lib"].flatMap((d) => sourceFiles(join(ROOT, d)));
  const anonUsers = files.filter((f) => /from\s+["'](@\/lib\/supabase|\.\.?\/supabase)["']/.test(readFileSync(f, "utf-8")));
  it("finds the anon-client users", () => expect(anonUsers.length).toBeGreaterThan(3));
  it.each(anonUsers.map((f) => relative(ROOT, f)))("%s", (rel) => {
    const src = read(rel);
    const tables = [...src.matchAll(/\bsupabase\s*\.\s*from\(\s*["']([a-z_]+)["']/g)].map((m) => m[1]);
    for (const t of tables) expect(ANON_ALLOWED_TABLES).toContain(t);
    expect(src).not.toMatch(/\bsupabase\s*\.\s*rpc\(/);
  });
});

// ── Session cookie ──────────────────────────────────────────────────────────
describe("customer session cookie", () => {
  const src = read("lib/customer-platform/session.ts");
  it("uses the __Host- prefix in production (Secure, host-only, Path=/)", () => {
    expect(src).toMatch(/SECURE_COOKIES \? "__Host-bbj_customer_session"/);
    const opts = src.slice(src.indexOf("function cookieOptions"), src.indexOf("function cookieOptions") + 300);
    expect(opts).toContain("httpOnly: true");
    expect(opts).toContain("secure: SECURE_COOKIES");
    expect(opts).toContain('sameSite: "lax"');
    expect(opts).toContain('path: "/"');
    expect(opts).not.toContain("domain");
  });
  it("stores only a hash of the token and rotates on login", () => {
    expect(src).toContain("token_hash: hashSessionToken(token)");
    expect(src).toContain('revoke_reason: "replaced_by_login"');
  });
  it("re-checks account status and auth link on every request", () => {
    expect(src).toContain('customer.account_status !== "active"');
    expect(src).toContain("customer.auth_user_id !== session.auth_user_id");
  });
});
