/**
 * Testing on the shared production database (migration_153, Preview).
 *
 * Preview deployments use the production Supabase project. These tests pin
 * the safeguards that make that safe: deployment classification, the
 * deny-by-default mutation gate, test-account-only sign-in and email, Stripe
 * test keys only, webhook mode checks, and engagement isolation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// lib/stripe builds its client at import: give it a (fake) test key.
vi.hoisted(() => { process.env.STRIPE_SECRET_KEY ??= "sk_test_unit"; });

const mocks = vi.hoisted(() => ({
  testCustomer: null as boolean | null,
  mayEmail: new Set<string>(),
  audit: [] as unknown[],
  orders: [] as { id: string; stripe_session_id: string | null }[],
}));

vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: () => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "or", "eq", "in", "is", "gte", "order"]) q[m] = () => q;
      q.limit = async () => ({ data: mocks.orders, error: null });
      q.maybeSingle = async () => ({ data: null, error: null });
      return q;
    },
  },
}));
vi.mock("@/lib/staff-session", () => ({ STAFF_SESSION_COOKIE: "staff", verifyStaffToken: async () => null }));
vi.mock("@/lib/audit", () => ({ logAudit: async (e: unknown) => { mocks.audit.push(e); } }));
vi.mock("@/lib/customer-platform/test-accounts", () => ({
  isTestCustomer: async () => mocks.testCustomer,
  testDeploymentMayEmail: async (a: string) => mocks.mayEmail.has(a),
}));

import { deploymentKind, isSharedDataTestDeployment, testDeploymentAllows } from "@/lib/test-environment";
import { selectStripeConfig, stripeKeyMode } from "@/lib/stripe";
import { crossModeOrders, eventReferences, orderPaymentMode, rejectCrossModeEvent } from "@/lib/stripe-mode-guard";
import { createResend, filterRecipients } from "@/lib/email/guarded-resend";
import { activityIsTest, engagementTables } from "@/lib/engagement/scope";
import { middleware } from "@/middleware";
import type Stripe from "stripe";

const ENV_KEYS = ["VERCEL_ENV", "NODE_ENV", "SHARED_DB_TEST_GUARD"] as const;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  mocks.testCustomer = null;
  mocks.mayEmail = new Set();
  mocks.audit = [];
  mocks.orders = [];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete (process.env as Record<string, string | undefined>)[k];
    else (process.env as Record<string, string | undefined>)[k] = saved[k];
  }
});
const setEnv = (v: Record<string, string | undefined>) => {
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) delete (process.env as Record<string, string | undefined>)[k];
    else (process.env as Record<string, string | undefined>)[k] = val;
  }
};

// ── 1. Deployment classification (server env only, fail closed) ────────────
describe("deploymentKind", () => {
  it("classifies from VERCEL_ENV and fails closed", () => {
    expect(deploymentKind({ VERCEL_ENV: "production", NODE_ENV: "production" })).toBe("production");
    expect(deploymentKind({ VERCEL_ENV: "preview", NODE_ENV: "production" })).toBe("test");
    expect(deploymentKind({ VERCEL_ENV: "development", NODE_ENV: "development" })).toBe("test");
    // An unidentified production build (e.g. self-hosted `next start`) is restricted.
    expect(deploymentKind({ NODE_ENV: "production" })).toBe("test");
    expect(deploymentKind({})).toBe("test");
    expect(deploymentKind({ NODE_ENV: "development" })).toBe("local");
    expect(deploymentKind({ NODE_ENV: "test" })).toBe("local");
    expect(deploymentKind({ NODE_ENV: "development", SHARED_DB_TEST_GUARD: "on" })).toBe("test");
    expect(deploymentKind({ VERCEL_ENV: "production", SHARED_DB_TEST_GUARD: "on" })).toBe("test");
  });

  it("never reads a client-visible flag", () => {
    const src = read("lib/test-environment.ts").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    expect(src).not.toMatch(/NEXT_PUBLIC_/);
  });
});

// ── 2. Deny-by-default mutation gate ────────────────────────────────────────
describe("testDeploymentAllows (Preview)", () => {
  it.each([
    ["POST", "/api/stripe/checkout"],
    ["POST", "/api/stripe/webhook"],
    ["POST", "/api/stripe/verify-admin"],
    ["POST", "/api/livestream-checkout"],
    ["POST", "/api/sourcing/offer/abc/pay"],
    ["POST", "/api/admin/customers/x/test-account"],
    ["POST", "/api/admin/store-credits"],
    ["POST", "/api/admin/coupons"],
    ["PATCH", "/api/admin/orders/x"],
    ["DELETE", "/api/admin/products/x"],
    ["POST", "/api/upload-image"],
    ["POST", "/api/create-upload-url"],
    ["POST", "/api/product-images"],
    ["POST", "/add"],
    ["POST", "/edit/abc"],
    ["POST", "/employee"],
    ["POST", "/api/validate-store-credit"],
    ["POST", "/api/validate-discount"],
    ["POST", "/api/subscribe"],
    ["POST", "/api/products/abc/unlock-reservation"],
    ["GET", "/api/cron/engagement-aggregate"],
    ["GET", "/api/cron/cleanup-image-uploads"],
    ["GET", "/api/cron/send-scheduled-coupons"],
    ["GET", "/api/unsubscribe"],
    ["GET", "/api/rewards/verify"],
    ["GET", "/api/stripe/session"],
  ])("refuses %s %s", (method, path) => {
    expect(testDeploymentAllows(method, path)).toBe(false);
  });

  it.each([
    ["GET", "/"],
    ["GET", "/products/some-piece"],
    ["GET", "/account/saved"],
    ["GET", "/customers-admin"],
    ["GET", "/api/admin/customers"],
    ["POST", "/api/customer-auth/request-code"],
    ["POST", "/api/customer-auth/verify-code"],
    ["POST", "/api/account/saved"],
    ["PUT", "/api/account/jade-preferences"],
    ["POST", "/api/engagement"],
    ["POST", "/api/discovery"],
    ["POST", "/api/products/cards"],
    ["POST", "/api/products/interest"],
    ["POST", "/api/approved/login"],
    ["POST", "/admin-login"],
  ])("allows %s %s", (method, path) => {
    expect(testDeploymentAllows(method, path)).toBe(true);
  });

  it("does not let a prefix trick through (exact paths stay exact)", () => {
    expect(testDeploymentAllows("POST", "/api/engagement/../stripe/checkout")).toBe(false);
    expect(testDeploymentAllows("POST", "/api/engagementx")).toBe(false);
    expect(testDeploymentAllows("POST", "/admin-login/other")).toBe(false);
  });
});

describe("middleware", () => {
  const post = (path: string) => new NextRequest(`https://preview.test${path}`, { method: "POST" });

  it("Preview: refuses checkout, webhook and admin mutations before any route runs", async () => {
    setEnv({ VERCEL_ENV: "preview", SHARED_DB_TEST_GUARD: undefined });
    for (const path of ["/api/stripe/checkout", "/api/stripe/webhook", "/api/admin/coupons", "/api/upload-image"]) {
      const res = await middleware(post(path));
      expect(res.status, path).toBe(403);
      expect(res.headers.get("x-test-deployment")).toBe("restricted");
    }
    const cron = await middleware(new NextRequest("https://preview.test/api/cron/engagement-aggregate"));
    expect(cron.status).toBe(403);
  });

  it("Preview: lets a test account's account request through to its route", async () => {
    setEnv({ VERCEL_ENV: "preview" });
    expect((await middleware(post("/api/account/saved"))).status).not.toBe(403);
  });

  it("production checkout is untouched", async () => {
    setEnv({ VERCEL_ENV: "production", SHARED_DB_TEST_GUARD: undefined });
    const res = await middleware(post("/api/stripe/checkout"));
    expect(res.status).not.toBe(403);
    expect(res.headers.get("x-test-deployment")).toBeNull();
  });
});

// ── 3. Stripe: Preview can never use live keys ──────────────────────────────
describe("selectStripeConfig", () => {
  const keys = {
    STRIPE_SECRET_KEY: "sk_test_abc",
    STRIPE_LIVE_SECRET_KEY: "sk_live_abc",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    STRIPE_LIVE_WEBHOOK_SECRET: "whsec_live",
  };

  it("Preview ignores NEXT_PUBLIC_CHECKOUT_MODE=live and uses the test key", () => {
    const c = selectStripeConfig({ ...keys, VERCEL_ENV: "preview", NEXT_PUBLIC_CHECKOUT_MODE: "live" });
    expect(c.live).toBe(false);
    expect(c.secretKey).toBe("sk_test_abc");
    expect(c.webhookSecret).toBe("whsec_test");
    expect(c.blocked).toBeNull();
  });

  it("Preview refuses Stripe entirely if the 'test' key is actually live", () => {
    const c = selectStripeConfig({ ...keys, STRIPE_SECRET_KEY: "sk_live_oops", VERCEL_ENV: "preview" });
    expect(c.blocked).toMatch(/TEST secret key/);
    expect(selectStripeConfig({ VERCEL_ENV: "preview" }).blocked).not.toBeNull();
  });

  it("production keeps its existing behaviour", () => {
    const live = selectStripeConfig({ ...keys, VERCEL_ENV: "production", NEXT_PUBLIC_CHECKOUT_MODE: "live" });
    expect(live).toMatchObject({ live: true, secretKey: "sk_live_abc", webhookSecret: "whsec_live", blocked: null });
    const beta = selectStripeConfig({ ...keys, VERCEL_ENV: "production", NEXT_PUBLIC_CHECKOUT_MODE: "beta" });
    expect(beta).toMatchObject({ live: false, secretKey: "sk_test_abc", blocked: null });
  });

  it("reads the mode from the key prefix", () => {
    expect(stripeKeyMode("sk_live_x")).toBe("live");
    expect(stripeKeyMode("rk_live_x")).toBe("live");
    expect(stripeKeyMode("sk_test_x")).toBe("test");
    expect(stripeKeyMode("pk_test_x")).toBe("invalid");
    expect(stripeKeyMode(undefined)).toBe("invalid");
  });

  it("checkout refuses on a test deployment inside the route too", () => {
    const src = read("app/api/stripe/checkout/route.ts");
    const guard = src.indexOf("if (isSharedDataTestDeployment())");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.indexOf("await req.json()"));
  });
});

// ── 4. Webhooks: signatures everywhere but local dev; modes never cross ─────
describe("Stripe webhook mode guard", () => {
  const ev = (livemode: boolean, object: Record<string, unknown>) =>
    ({ id: "evt_1", type: "charge.refunded", livemode, data: { object } }) as unknown as Stripe.Event;

  it("classifies orders by the Stripe session they were created with (no session = real)", () => {
    expect(orderPaymentMode({ id: "o", stripe_session_id: "cs_test_1" })).toBe("test");
    expect(orderPaymentMode({ id: "o", stripe_session_id: "cs_live_1" })).toBe("live");
    expect(orderPaymentMode({ id: "o", stripe_session_id: null })).toBe("live");
  });

  it("finds the ids an event could act on", () => {
    const refs = eventReferences(ev(false, { id: "ch_1", payment_intent: "pi_1", metadata: { order_id: "11111111-1111-4111-8111-111111111111" } }));
    expect(refs.stripeIds.sort()).toEqual(["ch_1", "pi_1"]);
    expect(refs.orderIds).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(eventReferences(ev(false, { id: "x'); drop", payment_intent: "pi_1,x" })).stripeIds).toEqual([]);
  });

  it("a test event can never touch a real order, nor a live event a test order", () => {
    const real = { id: "r", stripe_session_id: "cs_live_9" };
    const manual = { id: "m", stripe_session_id: null };
    const test = { id: "t", stripe_session_id: "cs_test_9" };
    expect(crossModeOrders({ livemode: false }, [real, manual, test]).map((o) => o.id)).toEqual(["r", "m"]);
    expect(crossModeOrders({ livemode: true }, [real, manual, test]).map((o) => o.id)).toEqual(["t"]);
  });

  it("rejects and audits a test event that refers to a real order", async () => {
    mocks.orders = [{ id: "real-order", stripe_session_id: "cs_live_1" }];
    const reason = await rejectCrossModeEvent(ev(false, { id: "ch_1", payment_intent: "pi_1" }), false);
    expect(reason).toMatch(/does not match the order/);
    expect(mocks.audit).toHaveLength(1);
    expect(JSON.stringify(mocks.audit[0])).toMatch(/order_mode_mismatch/);
  });

  it("rejects an event whose mode differs from the deployment's", async () => {
    expect(await rejectCrossModeEvent(ev(true, { id: "ch_1" }), false)).toMatch(/does not match this deployment/);
    expect(await rejectCrossModeEvent(ev(false, { id: "ch_1" }), true)).toMatch(/does not match this deployment/);
  });

  it("lets a consistent event through", async () => {
    mocks.orders = [{ id: "t", stripe_session_id: "cs_test_1" }];
    expect(await rejectCrossModeEvent(ev(false, { id: "ch_1", payment_intent: "pi_1" }), false)).toBeNull();
  });

  it("the route requires a signature except in local development, and guards before handling", () => {
    const src = read("app/api/stripe/webhook/route.ts");
    expect(src).toMatch(/const unsignedTestEventsAllowed = !isLive && deploymentKind\(\) === "local";/);
    expect(src).toMatch(/if \(!unsignedTestEventsAllowed \|\| \(signature && webhookSecret\)\)/);
    expect(src.indexOf("rejectCrossModeEvent(event, isLive)")).toBeLessThan(src.indexOf("beginWebhookEvent(event)"));
    expect(src).toMatch(/const isLive = stripeLiveMode;/);
  });
});

// ── 5. Email: only approved test recipients on a test deployment ────────────
describe("guarded Resend", () => {
  it("drops every recipient that is not approved", async () => {
    const may = async (a: string) => a === "tester@example.test";
    expect(await filterRecipients({ to: ["real@example.com"], subject: "x" }, may)).toBeNull();
    const kept = await filterRecipients({ to: ["Real <real@example.com>", "Tester <tester@example.test>"], bcc: "real2@example.com" }, may);
    expect(kept).toMatchObject({ to: ["Tester <tester@example.test>"], bcc: [] });
  });

  it("suppresses sends and broadcasts on a test deployment without calling Resend", async () => {
    const client = createResend("re_test_key", true);
    const res = (await client.emails.send({ from: "a@b.c", to: "real@example.com", subject: "s", html: "x" })) as { error: { name: string } };
    expect(res.error.name).toBe("test_deployment_suppressed");
    const b = (await client.batch.send([{ from: "a@b.c", to: "real@example.com", subject: "s", html: "x" }])) as { error: { name: string } };
    expect(b.error.name).toBe("test_deployment_suppressed");
    const bc = (await client.broadcasts.send("b_1")) as { error: { name: string } };
    expect(bc.error.name).toBe("test_deployment_suppressed");
  });

  it("is a plain client in production", () => {
    const client = createResend("re_test_key", false);
    expect(client.emails.send.name).toBe("send");
  });

  it("is the only place a Resend client is constructed", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(join(ROOT, dir))) {
        const p = join(dir, f);
        if (statSync(join(ROOT, p)).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f) && /new Resend\(/.test(read(p)) && p !== join("lib", "email", "guarded-resend.ts")) offenders.push(p);
      }
    };
    walk("lib");
    walk("app");
    expect(offenders).toEqual([]);
  });
});

// ── 6. Engagement: test activity is flagged and kept out of public data ─────
describe("engagement scope", () => {
  it("everything recorded on a test deployment is test activity", async () => {
    setEnv({ VERCEL_ENV: "preview" });
    expect(isSharedDataTestDeployment()).toBe(true);
    expect(await activityIsTest(null)).toBe(true);
    expect(engagementTables().stats).toBe("product_engagement_stats_test");
    expect(engagementTables().refresh).toBe("refresh_product_engagement_stats_test");
  });

  it("in production, only designated test accounts are test activity; unknown = not recorded", async () => {
    setEnv({ VERCEL_ENV: "production" });
    expect(await activityIsTest(null)).toBe(false);
    mocks.testCustomer = true;
    expect(await activityIsTest("c-1")).toBe(true);
    mocks.testCustomer = false;
    expect(await activityIsTest("c-1")).toBe(false);
    mocks.testCustomer = null;
    expect(await activityIsTest("c-1")).toBeNull();
    expect(engagementTables().stats).toBe("product_engagement_stats");
  });

  it("every reader of the aggregates goes through the scope", () => {
    const files = [
      "lib/discovery/server.ts",
      "app/products/page.tsx",
      "app/admin/engagement/page.tsx",
      "app/api/products/interest/route.ts",
      "lib/engagement/aggregate.ts",
    ];
    for (const f of files) {
      const src = read(f).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      expect(src, f).not.toMatch(/from\("(product_engagement_stats|product_affinity|engagement_aggregation_runs)"\)/);
      expect(src, f).not.toMatch(/rpc\("refresh_product_engagement_stats"/);
    }
    expect(read("app/api/products/interest/route.ts")).toMatch(/\.eq\("is_test", scope === "test"\)/);
  });

  it("test and public results never share a cache entry", () => {
    const src = read("lib/discovery/server.ts");
    expect(src).toMatch(/\["discovery-ranked-v1", SCOPE\]/);
    expect(src).toMatch(/\["discovery-trending-ids-v1", SCOPE\]/);
  });

  it("writes carry is_test", () => {
    const src = read("lib/engagement/server.ts");
    expect(src.match(/is_test: isTest/g)?.length).toBe(3);
    expect(src).toMatch(/if \(isTest === null\) return 0;/);
  });
});

// ── 7. migration_153: additive; public statistics exclude test activity ─────
describe("migration_153", () => {
  const sql = read("supabase/migration_153.sql");
  const code = sql.replace(/--[^\n]*/g, "");
  const fnBody = (name: string) => {
    const m = code.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\$\\$;`));
    expect(m, name).not.toBeNull();
    return m![0];
  };

  it("changes no business row: DML only inside the aggregation functions, on aggregate tables", () => {
    const outside = code.replace(/CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;/g, "");
    // (GRANT … UPDATE … is a privilege list, not a statement.)
    expect(outside).not.toMatch(/(^|;)\s*(UPDATE\s+\S+\s+SET|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE)\b/im);
    for (const name of ["refresh_product_engagement_stats", "refresh_product_engagement_stats_test"]) {
      for (const m of fnBody(name).matchAll(/\b(?:INSERT INTO|DELETE FROM|UPDATE)\s+(public\.\w+)/gi)) {
        expect(m[1]).toMatch(/^public\.(product_engagement_stats|product_affinity|engagement_aggregation_runs)(_test)?$/);
      }
    }
    expect(code).not.toMatch(/\b(orders|order_items|store_credits|store_credit_ledger|coupon_redemptions|rewards_tokens|referrals)\b\s+SET/i);
  });

  it("the public function excludes test events, test carts and test accounts", () => {
    const pub = fnBody("refresh_product_engagement_stats");
    expect(pub).toMatch(/AND NOT e\.is_test/);
    expect(pub).toMatch(/AND NOT EXISTS \(SELECT 1 FROM public\.customers tc WHERE tc\.id = e\.customer_id AND tc\.is_test_account\)/);
    expect(pub.match(/AND NOT c\.is_test_account/g)?.length).toBe(2);
    expect(pub.match(/NOT ci\.is_test|NOT is_test/g)?.length).toBe(3);
    expect(pub).not.toMatch(/public\.\w+_test\b/);
  });

  it("the test function reads only test activity and writes only test tables", () => {
    const t = fnBody("refresh_product_engagement_stats_test");
    expect(t).not.toMatch(/public\.(product_engagement_stats|product_affinity|engagement_aggregation_runs)\b(?!_test)/);
    expect(t).toMatch(/AND \(e\.is_test OR EXISTS/);
    expect(t).not.toMatch(/NOT e\.is_test|NOT c\.is_test_account|NOT ci\.is_test/);
  });

  it("is otherwise identical to migration_151's function", () => {
    const orig = read("supabase/migration_151.sql").match(/CREATE OR REPLACE FUNCTION public\.refresh_product_engagement_stats\([\s\S]*?\$\$;/)![0];
    const pub = sql.match(/CREATE OR REPLACE FUNCTION public\.refresh_product_engagement_stats\([\s\S]*?\$\$;/)![0];
    const strip = (s: string) =>
      s.replace(/\n\s*AND NOT e\.is_test\n\s*AND NOT EXISTS \(SELECT 1 FROM public\.customers tc WHERE tc\.id = e\.customer_id AND tc\.is_test_account\)/, "")
        .replace(/ AND NOT c\.is_test_account/g, "")
        .replace(/NOT ci\.is_test AND /g, "")
        .replace(/NOT is_test AND /g, "");
    expect(strip(pub)).toBe(orig);
  });

  it("test accounts default to off and nothing is designated by the migration", () => {
    expect(code).toMatch(/is_test_account boolean NOT NULL DEFAULT false/);
    expect(code).toMatch(/engagement_events ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false/);
    expect(code).toMatch(/cart_interest\s+ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false/);
  });
});

// ── 8. Financial reporting keeps excluding test orders ──────────────────────
describe("financial reporting", () => {
  it("the sales report still classifies cs_test_ orders as test and excludes them", () => {
    const src = read("lib/sales-report/build.ts");
    expect(src).toMatch(/function isTestOrder\(o: RawOrder\): boolean \{\s*return !!o\.stripe_session_id && o\.stripe_session_id\.startsWith\("cs_test_"\);/);
  });

  it("test orders cannot be created from Preview: checkout and every payment route are refused", () => {
    for (const p of ["/api/stripe/checkout", "/api/livestream-checkout", "/api/sourcing/offer/x/pay", "/api/service-requests/x/checkout"]) {
      expect(testDeploymentAllows("POST", p), p).toBe(false);
    }
  });
});

// ── 9. Admin-only designation ───────────────────────────────────────────────
describe("test account designation", () => {
  it("is admin-only, same-origin, audited and touches only the label", () => {
    const src = read("app/api/admin/customers/[id]/test-account/route.ts");
    expect(src).toMatch(/if \(!\(await requireAdminSession\(\)\)\)/);
    expect(src).toMatch(/isSameOrigin\(req\)/);
    expect(src).toMatch(/logAudit\(/);
    const update = src.match(/\.update\(\{([^}]*)\}\)/)![1];
    expect(update.split(",").map((s) => s.split(":")[0].trim()).sort()).toEqual(["is_test_account", "test_account_changed_at", "test_account_changed_by"]);
  });

  it("the badge is admin-interface only (never rendered by a storefront page)", () => {
    const page = read("app/customers-admin/[id]/page.tsx");
    expect(page).toMatch(/showAccountPanel && <TestAccountPanel/);
  });
});

// ── 10. Database write backstop (independent of route matching) ─────────────
import { guardTestDeploymentWrites, TEST_DEPLOYMENT_WRITABLE_TABLES, TEST_DEPLOYMENT_CALLABLE_FUNCTIONS, TEST_DEPLOYMENT_WRITE_REFUSED } from "@/lib/supabase-write-guard";

describe("database write backstop on a test deployment", () => {
  function fakeClient() {
    const calls: string[] = [];
    const builder = (table: string) => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "insert", "update", "upsert", "delete", "eq", "in", "single"]) {
        b[m] = () => { calls.push(`${table}.${m}`); return b; };
      }
      b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res);
      return b;
    };
    const bucket = (name: string) => ({
      upload: async () => { calls.push(`storage:${name}.upload`); return { data: {}, error: null }; },
      remove: async () => { calls.push(`storage:${name}.remove`); return { data: {}, error: null }; },
      createSignedUploadUrl: async () => { calls.push(`storage:${name}.signedUpload`); return { data: {}, error: null }; },
      getPublicUrl: () => { calls.push(`storage:${name}.publicUrl`); return { data: { publicUrl: "u" } }; },
    });
    const client = {
      from: (t: string) => builder(t),
      rpc: (fn: string) => { calls.push(`rpc:${fn}`); return Promise.resolve({ data: null, error: null }); },
      storage: { from: bucket },
      auth: { admin: {} },
    };
    return { client, calls };
  }

  it("refuses writes to financial, inventory and product tables without contacting the database", async () => {
    const { client, calls } = fakeClient();
    const g = guardTestDeploymentWrites(client);
    for (const table of ["orders", "order_items", "products", "store_credits", "coupon_campaigns", "campaign_events", "inventory_batches", "payments", "product_engagement_stats"]) {
      for (const m of ["insert", "update", "upsert", "delete"] as const) {
        const r = await (g.from(table) as unknown as Record<string, (x?: unknown) => { eq: (...a: unknown[]) => { select: () => { single: () => Promise<{ error: { code: string } | null }> } } }>)[m]({}).eq("id", "x").select().single();
        expect(r.error?.code).toBe(TEST_DEPLOYMENT_WRITE_REFUSED);
      }
    }
    expect(calls.filter((c) => !c.endsWith(".select") && !c.endsWith(".eq"))).toEqual([]);
  });

  it("still reads every table", async () => {
    const { client, calls } = fakeClient();
    const g = guardTestDeploymentWrites(client);
    const r = await (g.from("orders") as unknown as { select: () => { eq: () => Promise<{ error: unknown }> } }).select().eq();
    expect(r.error).toBeNull();
    expect(calls).toEqual(["orders.select", "orders.eq"]);
  });

  it("lets customer-account tables be written", async () => {
    const { client, calls } = fakeClient();
    const g = guardTestDeploymentWrites(client);
    await (g.from("customer_saved_products") as unknown as { insert: (x: unknown) => Promise<unknown> }).insert({});
    expect(calls).toEqual(["customer_saved_products.insert"]);
  });

  it("allows only listed RPCs (no payment, credit, coupon or public aggregation function)", async () => {
    const { client, calls } = fakeClient();
    const g = guardTestDeploymentWrites(client);
    for (const fn of ["redeem_store_credit_reservation", "reserve_store_credit", "redeem_coupon_campaign", "next_order_number", "apply_inventory_allocation", "refresh_product_engagement_stats", "purge_engagement_events", "adjust_store_credit_balance"]) {
      const r = (await g.rpc(fn)) as { error: { code: string } | null };
      expect(r.error?.code).toBe(TEST_DEPLOYMENT_WRITE_REFUSED);
    }
    await g.rpc("refresh_product_engagement_stats_test");
    expect(calls).toEqual(["rpc:refresh_product_engagement_stats_test"]);
  });

  it("refuses storage uploads and removals, allows public URLs", async () => {
    const { client, calls } = fakeClient();
    const g = guardTestDeploymentWrites(client);
    const b = g.storage.from("jade-images");
    expect((await b.upload()).error).toMatchObject({ code: TEST_DEPLOYMENT_WRITE_REFUSED });
    expect((await b.remove()).error).toMatchObject({ code: TEST_DEPLOYMENT_WRITE_REFUSED });
    expect((await b.createSignedUploadUrl()).error).toMatchObject({ code: TEST_DEPLOYMENT_WRITE_REFUSED });
    b.getPublicUrl();
    expect(calls).toEqual(["storage:jade-images.publicUrl"]);
  });

  it("the writable lists hold no financial, order, product or inventory table", () => {
    const forbidden = /^(orders?|order_|payment|store_credit|coupon|discount|products?$|product_|inventory|reservation|shipment|refund|payout|campaign|claim|sourcing)/;
    for (const t of TEST_DEPLOYMENT_WRITABLE_TABLES) expect(t, t).not.toMatch(/^(orders?|order_.*|payments?|store_credit.*|coupon.*|products?|product_options|inventory.*|reservations?|shipments?)$/);
    // customer_save_birthday writes only customer_settings + audit_logs (both above); issue_birthday_reward
    // (which creates a coupon) and admin_birthday_action must never be callable on a test deployment.
    expect(TEST_DEPLOYMENT_CALLABLE_FUNCTIONS.has("issue_birthday_reward")).toBe(false);
    expect(TEST_DEPLOYMENT_CALLABLE_FUNCTIONS.has("admin_birthday_action")).toBe(false);
    for (const fn of TEST_DEPLOYMENT_CALLABLE_FUNCTIONS) if (!["customer_account_link", "customer_auth_rate_check", "record_customer_recent_view", "customer_save_birthday", "refresh_product_engagement_stats_test", "storefront_facet_counts", "listing_health_trend", "image_path_is_referenced"].includes(fn)) expect.fail(fn);
    expect([...TEST_DEPLOYMENT_WRITABLE_TABLES].filter((t) => forbidden.test(t))).toEqual([]);
  });

  it("the service client is wrapped on restricted deployments only", () => {
    const src = read("lib/supabase-admin.ts");
    expect(src).toMatch(/isSharedDataTestDeployment\(\) \? guardTestDeploymentWrites\(client\) : client/);
  });

  it("sign-in on a test deployment never backfills orders or store credits", () => {
    expect(read("lib/customer-platform/link.ts")).toMatch(/p_backfill: historicalLinkingEnabled\(\) && !isSharedDataTestDeployment\(\)/);
  });
});

// ── 11. Webhook hardening ────────────────────────────────────────────────────
describe("Stripe webhook hardening", () => {
  const src = () => read("app/api/stripe/webhook/route.ts");

  it("the route itself refuses on a test deployment, before reading the body", () => {
    const s = src();
    const post = s.indexOf("export async function POST");
    expect(s.indexOf("if (isSharedDataTestDeployment())", post)).toBeGreaterThan(post);
    expect(s.indexOf("if (isSharedDataTestDeployment())", post)).toBeLessThan(s.indexOf("req.arrayBuffer()", post));
  });

  it("unsigned events are only possible in local development in test mode", () => {
    const s = src();
    expect(s).toMatch(/const unsignedTestEventsAllowed = !isLive && deploymentKind\(\) === "local";/);
    expect(s).toMatch(/if \(!unsignedTestEventsAllowed \|\| \(signature && webhookSecret\)\)/);
    expect(s).toMatch(/if \(!sig \|\| !webhookSecret\)/);
    expect(s).toMatch(/stripe\.webhooks\.constructEvent\(bodyBuffer, sig, webhookSecret\)/);
  });

  it("a deployed environment can never classify as local", () => {
    for (const NODE_ENV of ["development", "test", "production", undefined]) {
      expect(deploymentKind({ VERCEL_ENV: "production", NODE_ENV })).toBe("production");
      expect(deploymentKind({ VERCEL_ENV: "preview", NODE_ENV })).toBe("test");
      expect(deploymentKind({ VERCEL_ENV: "development", NODE_ENV })).toBe("test");
    }
    // System env vars not exposed: a deployed build runs with NODE_ENV=production
    expect(deploymentKind({ NODE_ENV: "production" })).toBe("test");
  });

  it("a missing webhook secret fails closed (no secret on a blocked deployment)", () => {
    const c = selectStripeConfig({ VERCEL_ENV: "preview", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_x" });
    expect(c.blocked).not.toBeNull();
  });
});
