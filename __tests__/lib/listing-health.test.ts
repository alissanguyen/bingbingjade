import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const revalidatePath = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { rpc: (...a: unknown[]) => rpc(...a), from: vi.fn() } }));

import { BadRequestError, NotInstalledError, loadMetrics, parseAction, parseFilter, parseSettings, runAction } from "@/lib/listings/health";
import { countFacets } from "@/lib/listings/facets";
import { keepVerified, validate, type ListingHealthSnapshot } from "@/lib/listings/ai";
import { publishErrorMessage, unavailableReason } from "@/lib/listings/visibility";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const op = uuid(999999);

beforeEach(() => { rpc.mockReset(); revalidatePath.mockReset(); });

describe("input", () => {
  it("drops unknown filter values and defaults a page view to due", () => {
    expect(parseFilter({ view: "constructor", category: "x;drop", vendor_id: "1", min_price: "-5", q: "  jade " })).toEqual({ view: "due", q: "jade" });
  });
  it("accepts the 30-day unconfirmed view", () => {
    expect(parseFilter({ view: "over30" })).toEqual({ view: "over30" });
  });
  it("never widens a bulk selection when the filter is wrong", () => {
    expect(() => parseAction({ action: "delist", selection: { mode: "filter", filter: { view: "nope" } } })).toThrow(BadRequestError);
    expect(() => parseAction({ action: "delist", selection: { mode: "ids", ids: [] } })).toThrow(BadRequestError);
    expect(() => parseAction({ action: "change_price", selection: { mode: "ids", ids: [uuid(1)] } })).toThrow(BadRequestError);
  });
  it("needs a future snooze date", () => {
    const sel = { mode: "ids", ids: [uuid(1)] };
    expect(() => parseAction({ action: "snooze", selection: sel, params: { until: "2020-01-01" } })).toThrow(BadRequestError);
    expect(() => parseAction({ action: "snooze", selection: sel })).toThrow(BadRequestError);
  });
  it("passes a relist confirmation only when it is exactly true", () => {
    const sel = { mode: "ids", ids: [uuid(1)] };
    expect(parseAction({ action: "relist", selection: sel, params: { confirmed_available: "yes" } }).params).toEqual({});
  });
  it("validates settings", () => {
    const ok = { default_interval_days: 60, price_tiers_enabled: false, price_tiers: [{ min_usd: 5000, days: 90 }, { min_usd: 0, days: 60 }], refresh_interval_days: 90, premium_min_usd: 5000 };
    expect(parseSettings(ok).price_tiers.map((t) => t.min_usd)).toEqual([0, 5000]);
    expect(() => parseSettings({ ...ok, default_interval_days: 0 })).toThrow(BadRequestError);
    expect(() => parseSettings({ ...ok, price_tiers: [{ min_usd: 100, days: 60 }] })).toThrow(BadRequestError);
  });
});

describe("runAction", () => {
  it("works in batches, reports every outcome and refreshes the storefront", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => uuid(i));
    let batch = 0;
    rpc.mockImplementation((fn: string, args: { p_ids: string[] }) => {
      if (fn === "listing_lifecycle_preview") return Promise.resolve({ data: { selected: 450, eligible: 450, blocked: {}, ids }, error: null });
      batch++;
      if (batch === 2) return Promise.resolve({ data: null, error: { message: "timeout", code: "57014" } });
      return Promise.resolve({ data: args.p_ids.map((id, i) => (i === 0 ? { id, result: "skipped", reason: "in_checkout" } : { id, result: "done" })), error: null });
    });
    const r = await runAction("delist", { mode: "ids", ids }, { reason: "unconfirmed" }, { operationId: op, actor: "admin", expected: 450 });
    expect(batch).toBe(3);
    expect(r).toMatchObject({ done: 248, skipped: [{ reason: "in_checkout", count: 2 }] });
    expect(r.failed).toHaveLength(200);
    expect(revalidatePath).toHaveBeenCalledWith("/products");
  });
  it("refreshes the storefront after marking pieces sold", async () => {
    vi.mocked(revalidatePath).mockClear();
    rpc.mockImplementation((fn: string) => Promise.resolve({ data: fn === "listing_lifecycle_preview" ? { selected: 1, eligible: 1, blocked: {}, ids: [uuid(1)] } : [{ id: uuid(1), result: "done" }], error: null }));
    const { action, selection, params } = parseAction({ action: "mark_sold", selection: { mode: "ids", ids: [uuid(1)] }, params: { note: " supplier sold it " } });
    expect(await runAction(action, selection, params, { operationId: op, actor: "admin", expected: 1 })).toMatchObject({ done: 1 });
    expect(rpc).toHaveBeenLastCalledWith("listing_lifecycle_apply", expect.objectContaining({ p_action: "mark_sold", p_params: { note: "supplier sold it" } }));
    expect(revalidatePath).toHaveBeenCalledWith("/products/[slug]", "page");
  });
  it("refuses a filter selection that grew after the admin confirmed it", async () => {
    rpc.mockResolvedValue({ data: { selected: 3, eligible: 3, blocked: {}, ids: [uuid(1), uuid(2), uuid(3)] }, error: null });
    await expect(runAction("delist", { mode: "filter", filter: { view: "due" } }, {}, { operationId: op, actor: "admin", expected: 2 })).rejects.toThrow(/More products match/);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it("says so when the migration hasn't been run", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "PGRST202", message: "not found" } });
    await expect(loadMetrics()).rejects.toThrow(NotInstalledError);
  });
});

describe("what customers can buy", () => {
  const p = { name: "Ring", status: "available", is_published: true };
  it("blocks sold, archived and delisted pieces and allows listed ones", () => {
    expect(unavailableReason(p)).toBeNull();
    expect(unavailableReason({ ...p, status: "on_sale" })).toBeNull();
    expect(unavailableReason({ ...p, status: "sold" })).toMatch(/already been sold/);
    expect(unavailableReason({ ...p, status: "archived" })).toMatch(/unavailable/);
    expect(unavailableReason({ ...p, is_published: false })).toMatch(/unavailable/);
    expect(unavailableReason({ ...p, is_published: null })).toMatch(/unavailable/);
  });
  it("explains why a delisted piece can't be published from /edit", () => {
    expect(publishErrorMessage("PRODUCT_DELISTED: relist")).toMatch(/Listing Health/);
    expect(publishErrorMessage("other")).toBe("other");
  });
});

it("counts storefront facets", () => {
  expect(countFacets([
    { status: "available", is_clearance: true, origin: "Myanmar", color: ["green", "white"], quick_ship: true },
    { status: "sold", is_clearance: false, origin: null, color: null, quick_ship: false },
  ])).toEqual({ status: { available: 1, sold: 1 }, origin: { Myanmar: 1 }, color: { green: 1, white: 1 }, shipping: { ship_now: 1, standard: 1 }, clearance: 1 });
});

describe("AI summary", () => {
  it("removes sentences with numbers the database didn't produce", () => {
    expect(keepVerified("There are 952 due. About 1,200 will sell soon. Start small.", [952])).toEqual({ text: "There are 952 due. Start small.", rejected: 1 });
    expect(keepVerified("Check Bangle 57.6mm first.", [], ["Bangle 57.6mm"]).rejected).toBe(0);
  });
  it("rejects a malformed reply and drops links to unknown views", () => {
    const snap = { counts: { due: 5 }, highest_priced_due: [] } as unknown as ListingHealthSnapshot;
    expect(() => validate({ headline: "x" }, snap)).toThrow();
    const { summary } = validate({ headline: "H", summary: "5 are due.", limitations: [], priorities: [
      { title: "Confirm", explanation: "Start here.", level: "high", view: "due" },
      { title: "Bad", explanation: "Nope.", level: "high", view: "delete_all" },
    ] }, snap);
    expect(summary.priorities.map((x) => x.title)).toEqual(["Confirm"]);
  });
});
