import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../helpers/supabase-mock";

const from = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/approved-auth", () => ({ getSessionUser: async () => ({ type: "admin" }), isAdmin: () => true }));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (t: string) => from(t) } }));
vi.mock("@/lib/orders", () => ({ isShipNowOrder: (i: { inventory_type?: string | null }[]) => i.length > 0 && i.every((x) => x.inventory_type === "available_now") }));
import { POST } from "@/app/api/admin/orders/[id]/shipments/route";

let inserted: Record<string, unknown>[];
beforeEach(() => { inserted = []; });
const add = async (types: (string | null)[]) => {
  from.mockImplementation((t: string) => {
    const q = chainable(t === "orders" ? { data: { id: "o", order_number: "BBJ-1", order_items: types.map((inventory_type) => ({ inventory_type })) }, error: null }
      : { data: { id: "s" }, error: null, count: 0 }) as Record<string, unknown>;
    const insert = q.insert as (...a: unknown[]) => unknown;
    q.insert = (v: unknown) => { inserted.push(...([v].flat() as Record<string, unknown>[])); return insert?.(v) ?? q; };
    return q;
  });
  await POST(new NextRequest("http://x", { method: "POST", body: JSON.stringify({ tracking_number: "1" }) }), { params: Promise.resolve({ id: "o" }) });
  return [inserted[0].fulfillment_type, inserted.length - 1];
};

it("gives a new shipment the order's own type and timeline", async () => {
  expect(await add(["available_now"])).toEqual(["available_now", 4]);
  inserted = [];
  expect(await add(["sourced_for_you"])).toEqual(["sourced_for_you", 7]);
  inserted = [];
  expect(await add(["available_now", null])).toEqual(["sourced_for_you", 7]);
});
