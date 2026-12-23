import { describe, it, expect, vi, beforeEach } from "vitest";
import { chainable } from "../helpers/supabase-mock";

const fromMock = vi.fn();
const restoreMock = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (...a: unknown[]) => fromMock(...a) } }));
vi.mock("@/lib/store-credit", () => ({ restoreStoreCredit: (...a: unknown[]) => restoreMock(...a) }));

const { releaseOrderResources } = await import("@/lib/order-resources");

beforeEach(() => { fromMock.mockReset(); restoreMock.mockReset(); });

describe("releaseOrderResources", () => {
  it("releases store credit, the piece, coupon and referral once", async () => {
    const products = chainable({ data: null, error: null });
    fromMock
      .mockReturnValueOnce(chainable({ data: { id: "o1" }, error: null })) // claim
      .mockReturnValueOnce(chainable({ data: { id: "o1", order_number: "1", store_credit_id: "sc1", store_credit_used_cents: 2500 }, error: null }))
      .mockReturnValueOnce(chainable({ data: [{ product_id: "p1", product_option_id: null }], error: null }))
      .mockReturnValueOnce(products)
      .mockReturnValue(chainable({ data: null, error: null }));
    expect(await releaseOrderResources("o1", { reason: "expired", createdBy: "system" })).toEqual({ released: true });
    expect(restoreMock).toHaveBeenCalledWith(expect.objectContaining({ storeCreditId: "sc1", amountCents: 2500 }));
    expect(products.update).toHaveBeenCalledWith({ status: "available" });
    expect(products.eq).toHaveBeenCalledWith("status", "sold");
  });

  it("returns sourcing credit the order consumed (credit_refunded) and resets a sourcing purchase", async () => {
    const ledgerInsert = chainable({ data: null, error: null });
    const tables: Record<string, ReturnType<typeof chainable>[]> = {
      orders: [
        chainable({ data: { id: "o1" }, error: null }), // claim
        chainable({ data: { id: "o1", order_number: "BBJ-1", store_credit_id: null, store_credit_used_cents: 0 }, error: null }),
      ],
      order_items: [chainable({ data: [], error: null })],
      sourcing_credit_ledger: [
        chainable({ data: [{ sourcing_request_id: "req-1", customer_email: "b@x.com", user_id: null, amount_cents: 10000, checkout_session_id: "cs_1", sourcing_checkout_offer_id: "offer-1" }], error: null }),
        ledgerInsert,
      ],
    };
    fromMock.mockImplementation((t: string) => tables[t]?.shift() ?? chainable({ data: null, error: null }));
    expect(await releaseOrderResources("o1", { reason: "Order BBJ-1 released", createdBy: "admin" })).toEqual({ released: true });
    expect(ledgerInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
      sourcing_request_id: "req-1", event_type: "credit_refunded", amount_cents: 10000, order_id: "o1",
    }));
    expect(fromMock).toHaveBeenCalledWith("sourcing_requests"); // purchase lookup (none here)
  });

  it("does nothing when another path already released (no double store-credit restore)", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: null, error: null }));
    expect(await releaseOrderResources("o1", { reason: "x", createdBy: "system" })).toEqual({ released: false });
    expect(restoreMock).not.toHaveBeenCalled();
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it("before migration_139 only the admin route may release unguarded", async () => {
    const missing = { code: "42703", message: "column resources_released_at does not exist" };
    fromMock.mockReturnValueOnce(chainable({ data: null, error: missing }));
    expect(await releaseOrderResources("o1", { reason: "x", createdBy: "system" })).toEqual({ released: false });

    fromMock
      .mockReturnValueOnce(chainable({ data: null, error: missing }))
      .mockReturnValueOnce(chainable({ data: { id: "o1", store_credit_id: null, store_credit_used_cents: 0 }, error: null }))
      .mockReturnValue(chainable({ data: [], error: null }));
    expect(await releaseOrderResources("o1", { reason: "x", createdBy: "admin", allowWithoutGuard: true })).toEqual({ released: true });
  });
});
