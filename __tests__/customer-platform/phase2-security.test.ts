import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ── Fakes ───────────────────────────────────────────────────────────────────
type Resolver = (table: string, filters: unknown[][]) => { data: unknown; error: unknown };
let resolver: Resolver = () => ({ data: null, error: null });
function query(table: string) {
  const filters: unknown[][] = [];
  const run = () => Promise.resolve(resolver(table, filters));
  const b: Record<string, unknown> = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => run().then(res, rej);
      if (prop === "maybeSingle" || prop === "single") return run;
      return (...args: unknown[]) => { filters.push([prop, ...args]); return b; };
    },
  });
  return b;
}
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: string) => query(t), rpc: () => Promise.resolve({ data: null, error: null }) } }));
let session: { customer: { id: string; email: string } } | null = null;
vi.mock("@/lib/customer-platform/session", () => ({
  getCustomerSession: async () => session,
  requireCustomer: async () => { throw new Error("not in tests"); },
}));
vi.mock("@/lib/customer-platform/rate-limit", () => ({ consumeRate: async () => true, hashIdentifier: () => "h", clientIp: () => "1.2.3.4" }));
let fresh = true;
vi.mock("@/lib/engagement/aggregate", () => ({ lastSuccessfulRunMs: async () => Date.now(), isFresh: () => fresh, refreshIfStale: async () => undefined }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8");
const PID = "11111111-2222-4333-8444-555555555555";
const CUST = "99999999-2222-4333-8444-555555555555";

function req(url: string, method: string, body?: unknown) {
  return new Request(`https://shop.test${url}`, {
    method,
    headers: { host: "shop.test", origin: "https://shop.test", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

const env = { ...process.env };
beforeEach(() => {
  process.env.CUSTOMER_ACCOUNTS_ENABLED = "true";
  delete process.env.CUSTOMER_PHASE2_FEATURES;
  session = null;
  resolver = () => ({ data: null, error: null });
});
afterEach(() => { process.env = { ...env }; });

// ── Feature flags default off ───────────────────────────────────────────────
describe("Phase 2 account routes are 404 until their flag is enabled", () => {
  const cases: [string, string, string, unknown][] = [
    ["@/app/api/account/saved/route", "GET", "/api/account/saved", undefined],
    ["@/app/api/account/saved/route", "POST", "/api/account/saved", { product_id: PID }],
    ["@/app/api/account/saved/route", "DELETE", "/api/account/saved", { product_id: PID }],
    ["@/app/api/account/saved/merge/route", "POST", "/api/account/saved/merge", { items: [] }],
    ["@/app/api/account/jade-preferences/route", "PUT", "/api/account/jade-preferences", {}],
    ["@/app/api/account/jade-preferences/route", "DELETE", "/api/account/jade-preferences", undefined],
    ["@/app/api/account/birthday/route", "PUT", "/api/account/birthday", { month: 1, day: 1 }],
    ["@/app/api/account/notifications/route", "PUT", "/api/account/notifications", { notify_price_drops: true }],
    ["@/app/api/account/privacy/route", "PUT", "/api/account/privacy", { personalization_opt_out: true }],
    ["@/app/api/account/recently-viewed/route", "POST", "/api/account/recently-viewed", { product_id: PID }],
    ["@/app/api/account/recently-viewed/route", "DELETE", "/api/account/recently-viewed", undefined],
    ["@/app/api/products/cards/route", "POST", "/api/products/cards", { ids: [PID] }],
  ];
  it.each(cases)("%s %s", async (mod, method, url, body) => {
    const m = (await import(mod)) as Record<string, (r: unknown) => Promise<Response>>;
    const res = await m[method](req(url, method, body));
    expect(res.status).toBe(404);
  });

  it("social proof returns no indicators when off", async () => {
    const { POST } = await import("@/app/api/products/interest/route");
    resolver = (t) => t === "product_engagement_stats" ? { data: { views_24h: 99, active_carts: 9, active_saves: 9 }, error: null } : { data: null, error: null };
    const res = await POST(req("/api/products/interest", "POST", { product_id: PID }));
    expect(await res.json()).toEqual({ indicators: [] });
  });

  it("account features also require CUSTOMER_ACCOUNTS_ENABLED", async () => {
    const { phase2AccountFeature, phase2Enabled } = await import("@/lib/customer-platform/flags");
    process.env.CUSTOMER_PHASE2_FEATURES = "saved_pieces";
    process.env.CUSTOMER_ACCOUNTS_ENABLED = "false";
    expect(phase2Enabled("saved_pieces")).toBe(true);
    expect(phase2AccountFeature("saved_pieces")).toBe(false);
    expect(phase2Enabled("birthday")).toBe(false);
  });
});

describe("account routes need a verified session", () => {
  it("saved POST without session → 401 even with the flag on", async () => {
    process.env.CUSTOMER_PHASE2_FEATURES = "saved_pieces";
    const { POST } = await import("@/app/api/account/saved/route");
    const res = await POST(req("/api/account/saved", "POST", { product_id: PID, customer_id: CUST }));
    expect(res.status).toBe(401);
  });
  it("cross-origin mutation is refused", async () => {
    process.env.CUSTOMER_PHASE2_FEATURES = "jade_preferences";
    session = { customer: { id: CUST, email: "x@y.test" } };
    const { PUT } = await import("@/app/api/account/jade-preferences/route");
    const r = new Request("https://shop.test/api/account/jade-preferences", { method: "PUT", headers: { host: "shop.test", origin: "https://evil.test" }, body: "{}" });
    const res = await PUT(r as never);
    expect(res.status).toBe(403);
  });
});

// ── Public social proof leaks nothing ───────────────────────────────────────
describe("/api/products/interest", () => {
  beforeEach(() => { process.env.CUSTOMER_PHASE2_FEATURES = "social_proof"; fresh = true; });
  const stats = { views_24h: 6, active_saves: 3, customer_id: CUST, email: "leak@x.test" };
  const OTHER = "88888888-2222-4333-8444-555555555555";
  // Live cart rows: two other people (one signed in, one guest) + optionally me.
  const otherCarts = [{ shopper_key: `c:${OTHER}`, customer_id: OTHER }, { shopper_key: "v:zzzzzzzzzzzzzzzzzzzz", customer_id: null }];
  function setup(self: { cart?: boolean; saved?: boolean; viewed?: boolean; extraCarts?: { shopper_key: string; customer_id: string | null }[] }, product: { is_published: boolean; status: string; reserved_until: string | null } = { is_published: true, status: "available", reserved_until: null }) {
    resolver = (t) => {
      if (t === "product_engagement_stats") return { data: stats, error: null };
      if (t === "products") return { data: product, error: null };
      if (t === "cart_interest") return { data: [...otherCarts, ...(self.extraCarts ?? []), ...(self.cart ? [{ shopper_key: `c:${CUST}`, customer_id: CUST }, { shopper_key: "v:abcdefghijklmnopqrstuv", customer_id: null }] : [])], error: null };
      if (t === "customer_saved_products") return { data: self.saved ? [{ id: "s" }] : [], error: null };
      if (t === "engagement_events") return { data: self.viewed ? [{ id: 1 }] : [], error: null };
      return { data: null, error: null };
    };
  }
  it("returns only display text — no counts object, ids or emails", async () => {
    setup({});
    const { POST } = await import("@/app/api/products/interest/route");
    const res = await POST(req("/api/products/interest", "POST", { product_id: PID }));
    const json = await res.json();
    expect(Object.keys(json)).toEqual(["indicators"]);
    expect(json.indicators.length).toBeLessThanOrEqual(2);
    const text = JSON.stringify(json);
    expect(text).not.toContain(CUST);
    expect(text).not.toContain("@");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });
  it("excludes the current signed-in shopper", async () => {
    session = { customer: { id: CUST, email: "x@y.test" } };
    setup({ cart: true, saved: true, viewed: true });
    const { POST } = await import("@/app/api/products/interest/route");
    const json = await (await POST(req("/api/products/interest", "POST", { product_id: PID, visitor_id: "abcdefghijklmnopqrstuv" }))).json();
    // carts: 2 others (my account + my browser rows count as me, not as 2) ✓; views 6-1=5 ✓; saves 3-1=2 ✗
    expect(json.indicators.map((i: { text: string }) => i.text)).toEqual(["In 2 other shoppers’ carts", "5 other shoppers viewed this in the past 24 hours"]);
  });
  it("counts one person once even with several cart rows", async () => {
    setup({ extraCarts: [{ shopper_key: "v:yyyyyyyyyyyyyyyyyyyy", customer_id: OTHER }] });
    const { POST } = await import("@/app/api/products/interest/route");
    const json = await (await POST(req("/api/products/interest", "POST", { product_id: PID }))).json();
    expect(json.indicators[0]).toEqual({ kind: "cart", text: "In 2 other shoppers’ carts" });
  });
  it("stale aggregates hide views/saves but live carts still count", async () => {
    fresh = false;
    setup({});
    const { POST } = await import("@/app/api/products/interest/route");
    const json = await (await POST(req("/api/products/interest", "POST", { product_id: PID }))).json();
    expect(json.indicators).toEqual([{ kind: "cart", text: "In 2 other shoppers’ carts" }]);
  });
  it("a removed or expired cart is not counted (query filters removed_at / last_activity_at)", () => {
    const code = read("app/api/products/interest/route.ts");
    expect(code).toMatch(/from\("cart_interest"\)[\s\S]*?\.is\("removed_at", null\)\.gte\("last_activity_at", since\)/);
  });
  it("never shows social proof for sold or reserved pieces", async () => {
    for (const product of [
      { is_published: true, status: "sold", reserved_until: null },
      { is_published: true, status: "available", reserved_until: new Date(Date.now() + 3600_000).toISOString() },
      { is_published: false, status: "available", reserved_until: null },
    ]) {
      setup({}, product);
      const { POST } = await import("@/app/api/products/interest/route");
      expect(await (await POST(req("/api/products/interest", "POST", { product_id: PID }))).json()).toEqual({ indicators: [] });
    }
  });
});

// ── Static guarantees ───────────────────────────────────────────────────────
function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = `${dir}/${f}`;
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : [p];
  });
}
const PHASE2_ACCOUNT_ROUTES = ["saved", "jade-preferences", "birthday", "notifications", "privacy", "recently-viewed"].flatMap((d) => walk(`app/api/account/${d}`));

describe("static guarantees", () => {
  it.each(PHASE2_ACCOUNT_ROUTES)("%s takes the customer only from the session", (f) => {
    const code = read(f);
    expect(code).toMatch(/phase2CustomerGuard|customerApiGuard/);
    expect(code).not.toMatch(/body\??\.customer_id|searchParams\.get\(["']customer/);
  });
  it("public card columns exclude internal/business fields", async () => {
    const { PUBLIC_PRODUCT_COLUMNS } = await import("@/lib/catalog/public-cards");
    expect(PUBLIC_PRODUCT_COLUMNS).not.toMatch(/cost|vendor|supplier|acquisition|margin|sourcing|profit|created_by|notes/i);
  });
  it("no randomness feeds engagement statistics or discovery", () => {
    for (const f of ["lib/engagement/social-proof.ts", "lib/engagement/aggregate.ts", "lib/discovery/scoring.ts", "lib/discovery/server.ts", "app/api/products/interest/route.ts", "app/api/discovery/route.ts", "app/components/discovery/SocialProof.tsx"]) {
      expect(read(f), f).not.toMatch(/Math\.random/);
    }
  });
  it("no customer-facing urgency or fabricated-activity wording", () => {
    const files = [...walk("app/components/discovery"), ...walk("app/components/saved"), "lib/engagement/social-proof.ts"];
    for (const f of files) expect(read(f).replace(/\/\/[^\n]*/g, ""), f).not.toMatch(/right now|selling fast|hurry|last chance|only \d+ left/i);
  });
  it("notification consent defaults are all off in the migration", () => {
    const sql = read("supabase/migration_151.sql");
    for (const k of ["notify_new_arrivals", "notify_bangle_size", "notify_price_drops", "notify_availability", "notify_birthday", "notify_exclusive_offers"]) {
      expect(sql).toMatch(new RegExp(`${k}\\s+boolean\\s+NOT NULL\\s+DEFAULT false`, "i"));
    }
    expect(sql).not.toMatch(/birth_year|date_of_birth/i);
  });
  it("migration 151 is additive (no drops of existing data, no financial tables touched)", () => {
    const sql = read("supabase/migration_151.sql").replace(/--[^\n]*/g, "")
      .replace(/DROP TABLE IF EXISTS _pe_\w+;/g, ""); // the aggregation function's own temp tables
    expect(sql).not.toMatch(/DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE/i);
    expect(sql).not.toMatch(/\b(orders|store_credits|coupon_campaigns|coupon_redemptions|payments)\b\s*(SET|ADD|DROP)/i);
    expect(sql).not.toMatch(/UPDATE\s+public\.(products|orders|customers)\b/i);
  });
  it("customer-specific Phase 2 data reaches admins only, never browsing history", () => {
    const page = read("app/customers-admin/[id]/page.tsx");
    expect(page).toMatch(/const showAccountPanel = isAdmin\(await getSessionUser\(\)\)/);
    expect(page).toMatch(/\{showAccountPanel && <CustomerPreferencesPanel/);
    const panel = read("app/customers-admin/[id]/CustomerPreferencesPanel.tsx");
    expect(panel).not.toMatch(/"use client"/); // server-rendered: data is never shipped to partners
    expect(panel).not.toMatch(/customer_recent_views|engagement_events|cart_interest/);
    const eng = read("app/admin/engagement/page.tsx");
    expect(eng).toMatch(/if \(!isAdmin\(await getSessionUser\(\)\)\) redirect/);
    expect(eng).not.toMatch(/customer_email|\.email\b/);
    expect(read("app/api/admin/engagement/refresh/route.ts")).toMatch(/requireAdminSession/);
  });
  it("the device analytics choice covers GA and Vercel Analytics, and the policy says so", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toMatch(/localStorage\.getItem\('bbj_eng_optout'\) === '1'/);
    expect(layout).toMatch(/globalPrivacyControl === true/);
    expect(layout).toMatch(/window\['ga-disable-\$\{GA_ID\}'\] = true/);
    expect(layout).not.toMatch(/<Analytics \/>|<SpeedInsights \/>/); // only the consent-aware wrappers
    const wrap = read("app/components/analytics/ConsentAwareAnalytics.tsx");
    expect((wrap.match(/beforeSend=\{\(event\) => \(analyticsOptedOut\(\) \? null : event\)\}/g) ?? []).length).toBe(2);
    expect(read("lib/engagement/client.ts")).toMatch(/const OPT_OUT_KEY = "bbj_eng_optout"/);
    const policy = read("app/privacy-policy/page.tsx");
    expect(policy).toMatch(/Google Analytics/);
    expect(policy).toMatch(/Vercel Web Analytics/);
    expect(policy).not.toMatch(/do not use [^.]*third-party analytics/i);
    expect(policy).not.toMatch(/birth year|year of birth/i);
  });
  it("Phase 2 adds no third-party AI/paid service", () => {
    for (const f of [...walk("lib/discovery"), ...walk("lib/engagement")]) {
      expect(read(f), f).not.toMatch(/openai|anthropic|@google\/generative|fetch\(["']https?:/i);
    }
  });
});
