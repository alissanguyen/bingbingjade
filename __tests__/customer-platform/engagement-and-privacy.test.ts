import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEDUP_WINDOW_MS, MAX_EVENTS_PER_REQUEST, dedupKey, isLikelyBot, isValidSessionId, validateClientEvents } from "@/lib/engagement/events";

const PID = "11111111-2222-4333-8444-555555555555";
const OPT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("validateClientEvents", () => {
  it("accepts allowlisted events and drops unknown metadata keys", () => {
    const out = validateClientEvents([
      { type: "product_view", product_id: PID, metadata: { option_id: OPT, email: "x@y.com", url: "https://x" } },
      { type: "checkout_start", metadata: { item_count: 3, flow: "legacy", total: 999 } },
    ]);
    expect(out).toEqual([
      { eventType: "product_view", productId: PID, metadata: { option_id: OPT } },
      { eventType: "checkout_start", productId: null, metadata: { item_count: 3, flow: "legacy" } },
    ]);
  });
  it("rejects server-only and unknown event types", () => {
    expect(validateClientEvents([{ type: "account_activated", product_id: PID }, { type: "purchase", product_id: PID }])).toEqual([]);
  });
  it("requires a valid product id for product events", () => {
    expect(validateClientEvents([{ type: "cart_add", product_id: "not-a-uuid" }, { type: "cart_add" }])).toEqual([]);
  });
  it("caps the batch size", () => {
    const many = Array.from({ length: 100 }, () => ({ type: "product_view", product_id: PID }));
    expect(validateClientEvents(many)).toHaveLength(MAX_EVENTS_PER_REQUEST);
  });
  it("handles garbage input", () => {
    expect(validateClientEvents("nope")).toEqual([]);
    expect(validateClientEvents([null, 1, "x"])).toEqual([]);
  });
});

describe("dedupKey", () => {
  const e = { eventType: "product_view" as const, productId: PID, metadata: {} };
  const sid = "abcdefghijklmnop1234";
  it("is stable within the window and changes after it", () => {
    const t = 1_800_000_000_000;
    const start = Math.floor(t / DEDUP_WINDOW_MS.product_view) * DEDUP_WINDOW_MS.product_view;
    expect(dedupKey(e, sid, start)).toBe(dedupKey(e, sid, start + DEDUP_WINDOW_MS.product_view - 1));
    expect(dedupKey(e, sid, start)).not.toBe(dedupKey(e, sid, start + DEDUP_WINDOW_MS.product_view));
  });
  it("differs per session and per product", () => {
    expect(dedupKey(e, sid, 0)).not.toBe(dedupKey(e, sid + "x", 0));
    expect(dedupKey(e, sid, 0)).not.toBe(dedupKey({ ...e, productId: OPT }, sid, 0));
  });
});

describe("session id & bot filtering", () => {
  it("validates anonymous session ids", () => {
    expect(isValidSessionId("abcdefghijklmnop")).toBe(true);
    expect(isValidSessionId("short")).toBe(false);
    expect(isValidSessionId("has spaces in it!!!!")).toBe(false);
    expect(isValidSessionId(undefined)).toBe(false);
  });
  it.each(["Googlebot/2.1", "curl/8.0", "HeadlessChrome/120", "", null])("treats %s as a bot", (ua) => {
    expect(isLikelyBot(ua as string | null)).toBe(true);
  });
  it("lets ordinary browsers through", () => {
    expect(isLikelyBot("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15")).toBe(false);
  });
});

// ── Privacy projections ─────────────────────────────────────────────────────
// Read the real source so widening a customer-facing select fails here.

const ROOT = join(__dirname, "..", "..");
function extractConst(file: string, name: string): string {
  const src = readFileSync(join(ROOT, file), "utf-8");
  const m = src.match(new RegExp(`export const ${name}\\s*=([\\s\\S]*?);`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  return m[1];
}

const FORBIDDEN_INTERNAL = [
  "cogs", "cost_", "imported_price_vnd", "price_display_usd", "sale_price_usd", "vendor", "notes", "internal",
  "margin", "profit", "tax_id", "risk", "stripe_payment_intent", "stripe_customer_id", "admin",
];

describe("customer-facing selects never include internal columns", () => {
  const SELECTS = [
    "CUSTOMER_ORDER_LIST_SELECT",
    "CUSTOMER_ORDER_DETAIL_SELECT",
    "CUSTOMER_COLLECTION_ORDER_SELECT",
    "CUSTOMER_PRODUCT_SELECT",
    "CUSTOMER_SHIPMENT_SELECT",
    "CUSTOMER_ADDRESS_SNAPSHOT_SELECT",
    "CUSTOMER_STORE_CREDIT_SELECT",
    "CUSTOMER_COUPON_SELECT",
  ];
  it.each(SELECTS)("%s", (name) => {
    const sel = extractConst("lib/customer-platform/account-data.ts", name);
    expect(sel).not.toMatch(/"\*"|\(\*\)|,\s*\*/);
    for (const col of FORBIDDEN_INTERNAL) expect(sel.toLowerCase()).not.toContain(col);
  });
  it("the live-product select carries no price columns", () => {
    const sel = extractConst("lib/customer-platform/account-data.ts", "CUSTOMER_PRODUCT_SELECT");
    expect(sel).not.toMatch(/price/);
  });
  it("the saved-address select carries no foreign customer data", () => {
    const sel = extractConst("lib/customer-platform/addresses.ts", "SAVED_ADDRESS_SELECT");
    expect(sel).not.toContain("customer_id");
  });
  it("the purchase snapshot allowlist in migration 146 carries no price or cost keys", () => {
    const sql = readFileSync(join(ROOT, "supabase/migration_146.sql"), "utf-8");
    const fn = sql.slice(sql.indexOf("_customer_product_snapshot"), sql.indexOf("order_items_product_snapshot"));
    expect(fn.length).toBeGreaterThan(100);
    expect(fn).not.toMatch(/'(price_usd|sale_price_usd|imported_price_vnd|price_display_usd|cogs[a-z_]*)'/);
  });
});

describe("customer API routes never trust a client-supplied customer id", () => {
  const ROUTES = [
    "app/api/account/profile/route.ts",
    "app/api/account/addresses/route.ts",
    "app/api/account/addresses/[id]/route.ts",
    "app/api/account/requests/route.ts",
    "app/api/account/preferences/route.ts",
  ];
  it.each(ROUTES)("%s resolves identity from the session", (file) => {
    const src = readFileSync(join(ROOT, file), "utf-8");
    expect(src).toContain("customerApiGuard");
    expect(src).toMatch(/session\.customer\.(id|email)/);
    expect(src).not.toMatch(/body\??\.customer_id|body\??\.customerId/);
  });
});
