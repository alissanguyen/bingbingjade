/**
 * createProduct with background-uploaded images: verify before writing,
 * finalize after, and treat a duplicate submit as the same listing.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = Record<string, unknown>;
const db = { products: [] as Row[], product_options: [] as Row[], product_originals: [] as Row[], vendors: [{ id: "v1", name: "Vendor" }] as Row[] };

function table(name: keyof typeof db) {
  const filters: ((r: Row) => boolean)[] = [];
  let op: "select" | "insert" | "upsert" = "select";
  let payload: Row | Row[] = {};
  let head = false;
  const run = () => {
    if (op === "insert") {
      const list = Array.isArray(payload) ? payload : [payload];
      if (name === "products" && list.some((p) => db.products.some((x) => x.sku && x.sku === p.sku))) {
        return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint products_sku_key" } };
      }
      const inserted = list.map((p) => ({ id: `${name}-${db[name].length + 1}`, ...p }));
      db[name].push(...inserted);
      return { data: inserted, error: null };
    }
    if (op === "upsert") return { data: null, error: null };
    const rows = db[name].filter((r) => filters.every((f) => f(r)));
    return head ? { data: null, error: null, count: rows.length } : { data: rows, error: null };
  };
  const b: Record<string, unknown> = {
    select: (_c?: string, o?: { head?: boolean }) => { head = !!o?.head; return b; },
    insert: (p: Row | Row[]) => { op = "insert"; payload = p; return b; },
    upsert: (p: Row) => { op = "upsert"; payload = p; return b; },
    update: () => b,
    eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; },
    single: async () => { const r = run(); return { ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data }; },
    maybeSingle: async () => { const r = run(); return { ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data }; },
    then: (res: (v: unknown) => unknown) => Promise.resolve(run()).then(res),
  };
  return b;
}

vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: keyof typeof db) => table(t) } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/pricing/settings", async () => {
  const { DEFAULT_PRICING_SETTINGS } = await import("@/lib/pricing/engine");
  return { loadPricingSettings: async () => DEFAULT_PRICING_SETTINGS };
});
vi.mock("@/lib/pricing/product-cost-store", () => ({
  saveProductPricingColumns: vi.fn(),
  // Same insert the action used to make directly, through the fake table.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  insertOptionsWithBase: (rows: Record<string, unknown>[]) => (table("product_options" as keyof typeof db) as any).insert(rows).select("id"),
}));
vi.mock("@/lib/approved-auth", () => ({
  getSessionUser: async () => ({ type: "admin" }),
  isAdmin: (s: { type: string } | null) => s?.type === "admin",
  isApproved: () => false,
  approvedCreatedBy: (id: string) => `approved:${id}`,
}));

const verifySessionImages = vi.fn();
const finalizeSession = vi.fn(async () => []);
const recordSessionOriginals = vi.fn(async () => {});
vi.mock("@/lib/product-images/server", () => ({
  verifySessionImages: (...a: unknown[]) => verifySessionImages(...a),
  finalizeSession: (...a: unknown[]) => finalizeSession(...(a as [])),
  recordSessionOriginals: (...a: unknown[]) => recordSessionOriginals(...(a as [])),
  uploaderIdentity: () => ({ createdBy: "admin", bucket: "jade-images", isEmployee: false }),
}));

import { createProduct } from "@/app/add/actions";

const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function form(images: string[], extra: Record<string, string> = {}) {
  const fd = new FormData();
  fd.append("name", "Icy bangle");
  fd.append("category", "bangle");
  fd.append("vendor_id", "v1");
  fd.append("sku", "00001234");
  fd.append("status", "available");
  fd.append("upload_session_id", SESSION);
  fd.append("options_json", JSON.stringify([{ label: "", size: "", price: "", status: "available" }]));
  images.forEach((i) => fd.append("imageUrls", i));
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
}

beforeEach(() => {
  db.products = []; db.product_options = []; db.product_originals = [];
  verifySessionImages.mockReset().mockResolvedValue({ ok: true, rows: [] });
  finalizeSession.mockClear();
  recordSessionOriginals.mockClear();
});

describe("createProduct with background uploads", () => {
  const imgs = ["wm/a-r1.webp", "wm/b-r2.webp"];

  it("saves the already-uploaded paths in order and finalizes the session", async () => {
    const res = await createProduct(form(imgs));
    expect(res).toEqual({ success: true });
    expect(db.products[0].images).toEqual(imgs);
    expect(verifySessionImages).toHaveBeenCalledWith(SESSION, imgs, expect.objectContaining({ requireAllFromSession: true }));
    expect(finalizeSession).toHaveBeenCalledWith(SESSION, "products-1", imgs);
    expect(recordSessionOriginals).toHaveBeenCalled();
  });

  it("refuses to save (and writes nothing) when an image isn't finished", async () => {
    verifySessionImages.mockResolvedValue({ ok: false, status: 409, error: "An image is still processing." });
    const res = await createProduct(form(imgs));
    expect(res.error).toMatch(/still processing/);
    expect(db.products).toHaveLength(0);
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("a duplicate submit of the same listing succeeds without creating a second product or options", async () => {
    expect(await createProduct(form(imgs))).toEqual({ success: true });
    expect(await createProduct(form(imgs))).toEqual({ success: true });
    expect(db.products).toHaveLength(1);
    expect(db.product_options).toHaveLength(1);
    expect(finalizeSession).toHaveBeenCalledTimes(2); // idempotent finalize, safe to repeat
  });

  it("a different listing reusing the SKU is rejected, not merged", async () => {
    await createProduct(form(imgs));
    const res = await createProduct(form(["wm/other-r1.webp"]));
    expect(res.error).toMatch(/SKU is already used/);
    expect(db.products).toHaveLength(1);
  });

  it("older clients without an upload session keep the previous behavior", async () => {
    const fd = form(imgs);
    fd.delete("upload_session_id");
    expect(await createProduct(fd)).toEqual({ success: true });
    expect(verifySessionImages).not.toHaveBeenCalled();
    expect(finalizeSession).not.toHaveBeenCalled();
  });
});
