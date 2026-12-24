import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { chainable } from "../helpers/supabase-mock";

const session = vi.fn();
const rpc = vi.fn();
const from = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/approved-auth", () => ({ getSessionUser: () => session(), isAdmin: (s: { type?: string } | null) => s?.type === "admin" }));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { rpc: (...a: unknown[]) => rpc(...a), from: (...a: unknown[]) => from(...a) } }));

import { GET as list } from "@/app/api/admin/listing-health/route";
import { POST as action } from "@/app/api/admin/listing-health/action/route";
import { GET as getSettings, PUT as putSettings } from "@/app/api/admin/listing-health/settings/route";
import { GET as history } from "@/app/api/admin/listing-health/history/route";
import { GET as aiGet, POST as aiPost } from "@/app/api/admin/listing-health/ai/route";
import { GET as archiveCron } from "@/app/api/cron/auto-archive-products/route";
import { bulkDelete, bulkUpdatePublished, bulkUpdateQuickShip } from "@/app/edit/bulk-actions";
import { deleteProduct } from "@/app/edit/[id]/actions";
import { claimCheckoutHolds } from "@/lib/checkout/holds";

const req = (body?: unknown) => new NextRequest("http://x/api", body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) });

beforeEach(() => { session.mockReset(); rpc.mockReset(); from.mockReset(); });

describe("authorization", () => {
  it.each([["signed out", null], ["partner", { type: "approved" }], ["employee", { type: "employee" }]])("refuses %s everywhere", async (_n, s) => {
    session.mockResolvedValue(s);
    const put = new NextRequest("http://x/api", { method: "PUT", body: "{}" });
    for (const r of await Promise.all([list(req()), action(req({})), getSettings(), putSettings(put), history(req()), aiGet(), aiPost(req({}))])) expect(r.status).toBe(401);
    expect(await bulkDelete(["a"])).toHaveProperty("error");
    expect(await bulkUpdatePublished(["a"], true)).toHaveProperty("error");
    expect(await bulkUpdateQuickShip(["a"], true)).toHaveProperty("error");
    expect(await deleteProduct("a")).toEqual({ error: "Unauthorized" });
    expect(rpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });
});

it("turns a failed database call into a plain message without internals", async () => {
  session.mockResolvedValue({ type: "admin" });
  rpc.mockResolvedValue({ data: null, error: { code: "XX000", message: "secret_table exploded" } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const r = await list(req());
  expect(r.status).toBe(500);
  expect(JSON.stringify(await r.json())).not.toContain("secret_table");
});

it("keeps Ship Now and inventory type in step", async () => {
  session.mockResolvedValue({ type: "admin" });
  const update = vi.fn(() => ({ in: () => Promise.resolve({ error: null, count: 1 }) }));
  from.mockReturnValue({ update });
  await bulkUpdateQuickShip(["a"], true);
  await bulkUpdateQuickShip(["a"], false);
  expect(update.mock.calls).toEqual([[{ quick_ship: true, inventory_type: "available_now" }], [{ quick_ship: false, inventory_type: "sourced_for_you" }]]);
});

it("sends totals with every list, and still lists when only the totals fail", async () => {
  session.mockResolvedValue({ type: "admin" });
  let down = false;
  rpc.mockImplementation((fn: string) => Promise.resolve(fn === "listing_health_metrics"
    ? (down ? { data: null, error: { message: "timeout", code: "57014" } } : { data: { over_120: 12 }, error: null })
    : { data: { total: 12, rows: [] }, error: null }));
  expect(await (await list(req())).json()).toMatchObject({ total: 12, metrics: { over_120: 12 } });
  down = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await (await list(req())).json()).toMatchObject({ total: 12, metrics: null });
});

it("no longer archives anything on a timer", async () => {
  expect(await (await archiveCron()).json()).toEqual({ archived: 0, retired: true });
  expect(from).not.toHaveBeenCalled();
});

it("reports a piece delisted at the moment of checkout as unavailable", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  rpc.mockResolvedValue({ data: null, error: { code: "P0001", message: `PRODUCT_UNAVAILABLE:${id}` } });
  from.mockReturnValue(chainable({ data: null, error: null }));
  const r = await claimCheckoutHolds("h", [{ productId: id, optionId: null }] as Parameters<typeof claimCheckoutHolds>[1], new Date());
  expect(r).toEqual({ ok: false, conflictProductId: id, unavailable: true });
});
