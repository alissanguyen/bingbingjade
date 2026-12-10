/**
 * Inventory Investments API — authorization, validation, idempotency, and
 * migration security checks.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

// Chainable Supabase mock: every builder method returns the builder; awaiting
// it (or .single()/.maybeSingle()) resolves to the result registered for
// "table:op". Records every call so tests can assert nothing was written.
type Result = { data: unknown; error: unknown; count?: number };
const results = new Map<string, Result>();
const calls: { table: string; op: string; payload?: unknown }[] = [];
function builder(table: string) {
  let op = "select";
  const b: Record<string, unknown> = {};
  const resolve = () => Promise.resolve(results.get(`${table}:${op}`) ?? { data: null, error: null });
  for (const m of ["select", "eq", "neq", "in", "is", "not", "or", "ilike", "order", "limit", "range", "gte", "lte"]) {
    b[m] = (...args: unknown[]) => { if (m === "select" && op === "select") calls.push({ table, op: "select", payload: args[0] }); return b; };
  }
  for (const m of ["insert", "update", "delete", "upsert"]) {
    b[m] = (payload?: unknown) => { op = m; calls.push({ table, op: m, payload }); return b; };
  }
  b.single = resolve;
  b.maybeSingle = resolve;
  b.then = (ok: (v: Result) => unknown, err: (e: unknown) => unknown) => resolve().then(ok, err);
  return b;
}
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: (table: string) => builder(table),
    rpc: (fn: string, args: unknown) => { calls.push({ table: `rpc:${fn}`, op: "rpc", payload: args }); return Promise.resolve(results.get(`rpc:${fn}`) ?? { data: "run-1", error: null }); },
    storage: { from: () => ({ createSignedUploadUrl: () => Promise.resolve({ data: { signedUrl: "https://signed" }, error: null }) }) },
  },
}));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
// generateReport (export route) pulls in server-only modules; not exercised here.
vi.mock("server-only", () => ({}));
let mockSession: unknown = null;
vi.mock("@/lib/approved-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/approved-auth")>();
  return { ...actual, getSessionUser: () => Promise.resolve(mockSession) };
});

const items = await import("@/app/api/admin/inventory-investments/items/route");
const item = await import("@/app/api/admin/inventory-investments/items/[id]/route");
const itemExpenses = await import("@/app/api/admin/inventory-investments/items/[id]/expenses/route");
const trips = await import("@/app/api/admin/inventory-investments/trips/route");
const trip = await import("@/app/api/admin/inventory-investments/trips/[id]/route");
const tripExpenses = await import("@/app/api/admin/inventory-investments/trips/[id]/expenses/route");
const settings = await import("@/app/api/admin/inventory-investments/settings/route");
const search = await import("@/app/api/admin/inventory-investments/product-search/route");
const docs = await import("@/app/api/admin/inventory-investments/documents/route");
const doc = await import("@/app/api/admin/inventory-investments/documents/[id]/route");
const exportRoute = await import("@/app/api/admin/inventory-investments/export/route");

const req = (method: string, body?: unknown, url = "http://localhost/api/x") =>
  new NextRequest(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const ctx = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) };
const ADMIN = { type: "admin" };
const PARTNER = { type: "approved", user: { id: "p1", role: "partner", email: "p@x.com", full_name: "P", access_level: "senior" } };

beforeEach(() => {
  results.clear();
  calls.length = 0;
  mockSession = null;
});

describe("authorization — every endpoint is admin-only", () => {
  const endpoints: [string, () => Promise<Response>][] = [
    ["POST items", () => items.POST(req("POST", { rows: [] }))],
    ["PATCH item", () => item.PATCH(req("PATCH", {}), ctx)],
    ["DELETE item", () => item.DELETE(req("DELETE"), ctx)],
    ["POST item expense", () => itemExpenses.POST(req("POST", {}), ctx)],
    ["DELETE item expense", () => itemExpenses.DELETE(req("DELETE", undefined, "http://localhost/x?expenseId=e"), ctx)],
    ["POST trip", () => trips.POST(req("POST", { name: "x" }))],
    ["PATCH trip", () => trip.PATCH(req("PATCH", { name: "x" }), ctx)],
    ["DELETE trip", () => trip.DELETE(req("DELETE"), ctx)],
    ["POST trip expense", () => tripExpenses.POST(req("POST", {}), ctx)],
    ["DELETE trip expense", () => tripExpenses.DELETE(req("DELETE", undefined, "http://localhost/x?expenseId=e"), ctx)],
    ["PATCH settings", () => settings.PATCH(req("PATCH", { cny_per_usd: 7 }))],
    ["GET product search", () => search.GET(req("GET", undefined, "http://localhost/x?q=bangle"))],
    ["POST document", () => docs.POST(req("POST", {}))],
    ["GET document", () => doc.GET(req("GET"), ctx)],
    ["DELETE document", () => doc.DELETE(req("DELETE"), ctx)],
    ["GET export", () => exportRoute.GET(req("GET", undefined, "http://localhost/x?kind=items"))],
  ];

  for (const [name, call] of endpoints) {
    it(`${name}: anonymous → 401, no data touched`, async () => {
      const res = await call();
      expect(res.status).toBe(401);
      expect(calls).toEqual([]);
    });
    it(`${name}: partner session → 401`, async () => {
      mockSession = PARTNER;
      const res = await call();
      expect(res.status).toBe(401);
      expect(calls).toEqual([]);
    });
  }
});

describe("bulk item creation", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    client_row_id: "11111111-1111-4111-8111-111111111111", item_name: "Lavender bangle", purchase_price_original: "1200",
    purchase_currency: "CNY", exchange_rate: "6.45", purchase_date: "2026-11-12", ...over,
  });

  it("rejects the whole submission when any row is invalid — nothing is inserted", async () => {
    mockSession = ADMIN;
    const res = await items.POST(req("POST", { rows: [row(), row({ client_row_id: "22222222-2222-4222-8222-222222222222", exchange_rate: "-1" })] }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.rowErrors).toEqual([{ index: 1, errors: expect.arrayContaining([expect.stringMatching(/greater than zero/)]) }]);
    expect(calls.filter((c) => c.op === "insert")).toEqual([]);
  });

  it("is idempotent: rows already saved by an earlier attempt aren't inserted again", async () => {
    mockSession = ADMIN;
    results.set("inventory_batch_items:select", { data: [{ id: "x", client_row_id: "11111111-1111-4111-8111-111111111111" }], error: null });
    const res = await items.POST(req("POST", { rows: [row()] }));
    expect(res.status).toBe(201);
    expect((await res.json()).skippedExisting).toBe(1);
    expect(calls.filter((c) => c.op === "insert")).toEqual([]);
  });

  it("stores the original amount, currency and historical rate with the mirrored USD cost", async () => {
    mockSession = ADMIN;
    results.set("inventory_batch_items:insert", { data: [{ id: "new", inventory_code: "INV-000001", client_row_id: "11111111-1111-4111-8111-111111111111" }], error: null });
    const res = await items.POST(req("POST", { rows: [row()] }));
    expect(res.status).toBe(201);
    const insert = calls.find((c) => c.op === "insert" && c.table === "inventory_batch_items");
    expect(insert?.payload).toEqual([expect.objectContaining({
      purchase_price_original: 1200, purchase_currency: "CNY", exchange_rate: 6.45, assigned_inventory_cost_usd: 186.05,
    })]);
  });

  it("refuses to link a product that already backs another inventory record", async () => {
    mockSession = ADMIN;
    results.set("products:select", { data: [{ id: "prod1", public_id: "ABC123" }], error: null });
    results.set("inventory_batch_items:select", { data: [{ id: "other", product_id: "prod1", inventory_code: "INV-000009", batch_id: null }], error: null });
    const res = await items.POST(req("POST", { rows: [row({ product_public_id: "ABC123" })] }));
    expect(res.status).toBe(409);
    expect(calls.filter((c) => c.op === "insert")).toEqual([]);
  });
});

describe("validation", () => {
  it("settings rejects zero / negative exchange rates", async () => {
    mockSession = ADMIN;
    expect((await settings.PATCH(req("PATCH", { cny_per_usd: 0 }))).status).toBe(400);
    expect((await settings.PATCH(req("PATCH", { vnd_per_usd: -25000 }))).status).toBe(400);
    expect(calls.filter((c) => c.op === "update")).toEqual([]);
  });

  it("documents reject executable / unexpected file types", async () => {
    mockSession = ADMIN;
    const res = await docs.POST(req("POST", { entity_type: "item", entity_id: "x", file_name: "evil.html", content_type: "text/html", size_bytes: 10 }));
    expect(res.status).toBe(400);
  });
});

describe("migration_134 security", () => {
  const sql = fs.readFileSync(path.join(process.cwd(), "supabase/migration_134.sql"), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

  it("enables RLS (service-role only) on every new table", () => {
    const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(\w+)/g)].map((m) => m[1]);
    expect(tables.length).toBeGreaterThan(0);
    for (const t of tables) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\.${t} ENABLE ROW LEVEL SECURITY`));
      expect(sql).toMatch(new RegExp(`ON public\\.${t} USING \\(false\\) WITH CHECK \\(false\\)`));
    }
  });

  it("creates the documents bucket as private", () => {
    expect(sql).toMatch(/VALUES \('inventory-documents', 'inventory-documents', false\)/);
  });

  it("is additive: no DROP TABLE / DROP COLUMN / DELETE outside the commented rollback", () => {
    expect(sql).not.toMatch(/\bDROP TABLE\b|\bDROP COLUMN\b|\bDELETE FROM\b|\bTRUNCATE\b/i);
  });
});

// ── Supplier batch line items ───────────────────────────────────────────────

const batchItems = await import("@/app/api/admin/inventory-batches/[id]/items/route");
const batchItem = await import("@/app/api/admin/inventory-batches/[id]/items/[itemId]/route");
const allocate = await import("@/app/api/admin/inventory-batches/[id]/allocate/route");
const allocation = await import("@/app/api/admin/inventory-batches/[id]/allocation/route");
const placeholders = await import("@/app/api/admin/inventory-batches/[id]/placeholders/route");
const bctx = { params: Promise.resolve({ id: "b1" }) };
const ictx = { params: Promise.resolve({ id: "b1", itemId: "i1" }) };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("supplier batch line items", () => {
  beforeEach(() => {
    mockSession = ADMIN;
    results.set("inventory_batches:select", { data: { id: "b1", sourcing_type: "supplier_batch", total_batch_cost_usd: 1217.92 }, error: null });
    results.set("accounting_settings:select", { data: { default_fixed_selling_usd: 20 }, error: null });
    results.set("inventory_batch_items:insert", { data: [], error: null });
  });

  it("new items default to Proportional and the $20 estimated selling expense", async () => {
    const res = await batchItems.POST(req("POST", { certificate_id: "9435" }), bctx);
    expect(res.status).toBe(201);
    const insert = calls.find((c) => c.op === "insert" && c.table === "inventory_batch_items");
    expect(insert?.payload).toEqual([expect.objectContaining({ allocation_method: "proportional", item_expense_usd: 20, product_id: null })]);
  });

  it("an explicit $0 expense is kept, not replaced by the default", async () => {
    await batchItems.POST(req("POST", { certificate_id: "9435", item_expense_usd: 0 }), bctx);
    const insert = calls.find((c) => c.op === "insert");
    expect(insert?.payload).toEqual([expect.objectContaining({ item_expense_usd: 0 })]);
  });

  it("bulk-creating 11 items → 11 rows, $220 pending selling expense, all Proportional", async () => {
    const items = Array.from({ length: 11 }, (_, k) => ({ client_row_id: uuid(k + 1), certificate_id: String(9435 + k) }));
    const res = await batchItems.POST(req("POST", { items }), bctx);
    expect(res.status).toBe(201);
    const rows = calls.find((c) => c.op === "insert")?.payload as { item_expense_usd: number; allocation_method: string }[];
    expect(rows).toHaveLength(11);
    expect(rows.reduce((s, r) => s + r.item_expense_usd, 0)).toBe(220);
    expect(rows.every((r) => r.allocation_method === "proportional")).toBe(true);
  });

  it("bulk create is idempotent per client_row_id", async () => {
    results.set("inventory_batch_items:select", { data: [{ client_row_id: uuid(1) }], error: null });
    const res = await batchItems.POST(req("POST", { items: [{ client_row_id: uuid(1), certificate_id: "9435" }] }), bctx);
    expect((await res.json()).skippedExisting).toBe(1);
    expect(calls.filter((c) => c.op === "insert")).toEqual([]);
  });

  it("editing updates the same row in place and only the changed fields", async () => {
    results.set("inventory_batch_items:select", { data: { id: "i1", batch_id: "b1", product_id: null, item_expense_usd: 20, allocation_method: "proportional" }, error: null });
    results.set("inventory_batch_items:update", { data: { id: "i1", product_id: null, item_expense_usd: 15, allocation_method: "proportional" }, error: null });
    const res = await batchItem.PATCH(req("PATCH", { item_expense_usd: 15 }), ictx);
    expect(res.status).toBe(200);
    const upd = calls.find((c) => c.op === "update");
    expect(upd?.payload).toMatchObject({ item_expense_usd: 15 });
    expect(upd?.payload).not.toHaveProperty("allocation_method");
    expect(calls.filter((c) => c.op === "insert" || c.op === "delete")).toEqual([]);
  });

  it("linking a product doesn't reset the item's expense or allocation method", async () => {
    results.set("inventory_batch_items:select", { data: { id: "i1", batch_id: "b1", product_id: null }, error: null });
    results.set("inventory_batch_items:update", { data: { id: "i1", product_id: "p9" }, error: null });
    await batchItem.PATCH(req("PATCH", { product_id: "p9" }), ictx);
    const upd = calls.find((c) => c.op === "update")?.payload as Record<string, unknown>;
    expect(Object.keys(upd).sort()).toEqual(["product_id", "updated_at"]);
  });

  it("rejects negative expenses and unknown allocation methods", async () => {
    results.set("inventory_batch_items:select", { data: { id: "i1", batch_id: "b1" }, error: null });
    expect((await batchItem.PATCH(req("PATCH", { item_expense_usd: -5 }), ictx)).status).toBe(400);
    expect((await batchItem.PATCH(req("PATCH", { allocation_method: "magic" }), ictx)).status).toBe(400);
    expect((await batchItems.PATCH(req("PATCH", { item_ids: [uuid(1)], item_expense_usd: -1 }), bctx)).status).toBe(400);
  });

  it("bulk update applies one value to the selected items of this batch only", async () => {
    results.set("inventory_batch_items:update", { data: [{ id: uuid(1) }, { id: uuid(2) }], error: null });
    const res = await batchItems.PATCH(req("PATCH", { item_ids: [uuid(1), uuid(2)], allocation_method: "manual" }), bctx);
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.op === "update")?.payload).toMatchObject({ allocation_method: "manual" });
  });

  const dpBatch = { id: "b1", name: "Dreamy", sourcing_type: "supplier_batch", total_batch_cost_usd: 1217.92, item_count: 11, allocation_status: "unallocated", missing_price_strategy: "average", default_reference_price_usd: null, allocation_calculated_at: null, allocation_finalized_at: null, allocation_input_hash: null, purchase_date: "2026-11-01", received_date: "2026-12-03" };
  const dpUnits = (n = 11, extra: Record<string, unknown> = {}) => Array.from({ length: n }, (_, k) => ({ id: uuid(k + 1), product_id: null, item_name: null, certificate_id: String(9435 + k), allocation_method: "proportional", assigned_inventory_cost_usd: 0, item_expense_usd: 20, planned_retail_price_usd: null, allocation_reference_price_usd: null, original_reference_price_usd: null, allocation_locked: false, created_at: "2026-12-03T00:00:00Z", ...extra }));

  it("preview with no prices uses an equal fallback across all units and saves nothing", async () => {
    results.set("inventory_batches:select", { data: dpBatch, error: null });
    results.set("inventory_batch_items:select", { data: dpUnits(), error: null });
    const res = await allocate.POST(req("POST", { mode: "preview" }), bctx);
    expect(res.status).toBe(200);
    const { plan } = await res.json();
    expect(plan.allocatedCents).toBe(121792);
    expect(plan.items.map((i: { afterCents: number }) => i.afterCents).reduce((a: number, b: number) => a + b, 0)).toBe(121792);
    expect(plan.items[0].referenceSource).toBe("equal_fallback");
    expect(calls.filter((c) => c.op !== "select")).toEqual([]);
  });

  it("apply writes everything through the single atomic database function", async () => {
    results.set("inventory_batches:select", { data: dpBatch, error: null });
    results.set("inventory_batch_items:select", { data: dpUnits(), error: null });
    const res = await allocate.POST(req("POST", { mode: "apply" }), bctx);
    expect(res.status).toBe(200);
    const rpc = calls.filter((c) => c.op === "rpc");
    expect(rpc).toHaveLength(1);
    expect((rpc[0].payload as { p_items: unknown[]; p_status: string }).p_items).toHaveLength(11);
    expect((rpc[0].payload as { p_status: string }).p_status).toBe("provisional");
    expect(calls.filter((c) => c.table === "inventory_batch_items" && c.op === "update")).toEqual([]); // no piecemeal writes
  });

  it("changing a sold item's cost needs explicit confirmation and a reason", async () => {
    results.set("inventory_batches:select", { data: { ...dpBatch, item_count: 2 }, error: null });
    results.set("inventory_batch_items:select", { data: dpUnits(2, { product_id: "p1" }), error: null });
    results.set("products:select", { data: [{ id: "p1", name: "x", status: "sold", price_display_usd: 500, sale_price_usd: null }], error: null });
    const res = await allocate.POST(req("POST", { mode: "apply" }), bctx);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("confirm_sold_changes");
    expect(calls.filter((c) => c.op === "rpc")).toEqual([]);
    const ok = await allocate.POST(req("POST", { mode: "apply", confirm_sold_changes: true, reason: "first allocation" }), bctx);
    expect(ok.status).toBe(200);
  });

  it("finalized / locked allocations can't be recalculated without reopening", async () => {
    results.set("inventory_batches:select", { data: { ...dpBatch, allocation_status: "finalized" }, error: null });
    results.set("inventory_batch_items:select", { data: dpUnits(), error: null });
    expect((await allocate.POST(req("POST", { mode: "apply" }), bctx)).status).toBe(409);
    results.set("inventory_batches:select", { data: { id: "b1", allocation_status: "locked" }, error: null });
    expect((await batchItem.PATCH(req("PATCH", { assigned_inventory_cost_usd: 5 }), ictx)).status).toBe(409);
  });

  it("finalize requires the full batch cost to be allocated; reopen requires a reason", async () => {
    results.set("inventory_batches:select", { data: { ...dpBatch, allocation_status: "provisional" }, error: null });
    results.set("inventory_batch_items:select", { data: dpUnits(5, { assigned_inventory_cost_usd: 100 }), error: null });
    expect((await allocation.PATCH(req("PATCH", { action: "finalize" }), bctx)).status).toBe(409);
    results.set("inventory_batches:select", { data: { ...dpBatch, allocation_status: "finalized" }, error: null });
    expect((await allocation.PATCH(req("PATCH", { action: "reopen" }), bctx)).status).toBe(400);
    expect((await allocation.PATCH(req("PATCH", { action: "reopen", reason: "new prices" }), bctx)).status).toBe(200);
  });

  it("placeholders: creates exactly the missing count, idempotent on repeat", async () => {
    results.set("inventory_batches:select", { data: { id: "b1", sourcing_type: "supplier_batch", item_count: 20, allocation_status: "provisional" }, error: null });
    results.set("inventory_batch_items:select", { data: null, error: null, count: 13 });
    results.set("inventory_batch_items:insert", { data: Array.from({ length: 7 }, (_, k) => ({ id: uuid(k) })), error: null });
    const res = await placeholders.POST(req("POST", {}), bctx);
    expect(res.status).toBe(201);
    const rows = calls.find((c) => c.op === "insert")?.payload as { placeholder_key: string; allocation_method: string; item_expense_usd: number; is_placeholder: boolean }[];
    expect(rows).toHaveLength(7);
    expect(rows[0]).toMatchObject({ placeholder_key: "b1:slot:14", allocation_method: "proportional", item_expense_usd: 20, is_placeholder: true });
    results.set("inventory_batch_items:insert", { data: null, error: { code: "23505", message: "dup" } });
    expect((await placeholders.POST(req("POST", {}), bctx)).status).toBe(409);
  });

  it("new endpoints are admin-only", async () => {
    mockSession = PARTNER;
    expect((await batchItems.PATCH(req("PATCH", { item_ids: [uuid(1)] }), bctx)).status).toBe(401);
    expect((await allocate.POST(req("POST"), bctx)).status).toBe(401);
    expect((await allocation.PATCH(req("PATCH", { action: "finalize" }), bctx)).status).toBe(401);
    expect((await allocation.GET(req("GET"), bctx)).status).toBe(401);
    expect((await placeholders.POST(req("POST", {}), bctx)).status).toBe(401);
    mockSession = null;
    expect((await batchItems.POST(req("POST", { items: [] }), bctx)).status).toBe(401);
  });
});
