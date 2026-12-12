import { describe, expect, it } from "vitest";
import { classifyForMigration, toApplyItem, type MigrationContext, type MigrationProductInput } from "@/lib/pricing/legacy-migration";
import { DEFAULT_PRICING_BUFFERS, PRICING_MODEL_VERSION, PRICING_MODEL_VERSION_V2, LEGACY_MIGRATED_MODEL_VERSION } from "@/lib/pricing/engine";

const NOW = new Date("2026-12-11T12:00:00Z");
const product = (o: Partial<MigrationProductInput> = {}): MigrationProductInput => ({
  id: "p1", name: "Bangle", status: "available", price_display_usd: 200, sale_price_usd: null,
  pricing_model_version: null, base_price_usd: null, sale_base_price_usd: null, pricing_migrated_at: null,
  reserved_until: null, reserved_livestream_item_id: null, pending_data: null, listing_status: null,
  quick_ship: false, inventory_type: null, is_published: true, ...o,
});
const ctx = (o: Partial<MigrationContext> = {}): MigrationContext => ({
  options: [], orders: [], activeCheckoutHold: false, activeReservation: false, livestreamStatuses: [], batchItems: [], now: NOW, ...o,
});
const run = (p: Partial<MigrationProductInput> = {}, c: Partial<MigrationContext> = {}) => classifyForMigration(product(p), ctx(c), DEFAULT_PRICING_BUFFERS);

describe("legacy migration classification", () => {
  it("migrates an unsold legacy product: base preserved, $5 round-up", () => {
    const d = run();
    expect(d.eligibility).toBe("eligible");
    expect(d.newPrice).toBe(225); // 200 / 0.9 = 222.22 → 225
    expect(d.unroundedPrice).toBeCloseTo(222.22, 2);
    expect(d.roundingAdjustment).toBeCloseTo(2.78, 2);
    expect(d.embeddedBuffer).toBe(25);
  });

  it("migrates regular and sale prices independently", () => {
    const d = run({ status: "on_sale", price_display_usd: 300, sale_price_usd: 240 });
    expect(d.eligibility).toBe("eligible");
    expect(d.newPrice).toBe(335); // 333.33 → 335
    expect(d.newSalePrice).toBe(270); // 266.67 → 270
  });

  it("never touches sold products, whatever else is true", () => {
    expect(run({ status: "sold" })).toMatchObject({ eligibility: "excluded", reason: "sold" });
    expect(run({ status: "sold", pricing_model_version: "manual" })).toMatchObject({ reason: "sold" });
    expect(run({}, { livestreamStatuses: ["paid"] })).toMatchObject({ eligibility: "excluded", reason: "sold_livestream" });
    expect(run({}, { batchItems: [{ batch_id: "b", disposition: "lost", archived_at: null }] })).toMatchObject({ eligibility: "excluded" });
  });

  it("defers held items instead of migrating them", () => {
    expect(run({ status: "reserved" })).toMatchObject({ eligibility: "deferred", reason: "reserved" });
    expect(run({ reserved_until: "2026-12-12T00:00:00Z" })).toMatchObject({ eligibility: "deferred" });
    expect(run({}, { activeCheckoutHold: true })).toMatchObject({ eligibility: "deferred", reason: "checkout_hold" });
    expect(run({}, { activeReservation: true })).toMatchObject({ eligibility: "deferred", reason: "reservation" });
    expect(run({}, { livestreamStatuses: ["checkout_sent"] })).toMatchObject({ eligibility: "deferred", reason: "livestream" });
    expect(run({}, { orders: [{ order_status: "order_confirmed", status: "unpaid", capture_status: "authorized" }] })).toMatchObject({ eligibility: "deferred", reason: "pending_order" });
  });

  it("expired holds and cancelled orders don't block", () => {
    expect(run({ reserved_until: "2026-12-01T00:00:00Z" }).eligibility).toBe("eligible");
    expect(run({}, { orders: [{ order_status: "order_cancelled", status: "paid", capture_status: null }] }).eligibility).toBe("eligible");
  });

  it("flags uncertain sale history for review", () => {
    expect(run({}, { orders: [{ order_status: "delivered", status: "paid", capture_status: null }] })).toMatchObject({ eligibility: "review", reason: "has_completed_order" });
    expect(run({}, { options: [{ id: "o1", label: "S", status: "sold", price_usd: null }] })).toMatchObject({ eligibility: "review", reason: "has_sold_option" });
  });

  it("never stacks a buffer on prices that may already contain one", () => {
    expect(run({ pricing_model_version: PRICING_MODEL_VERSION })).toMatchObject({ eligibility: "excluded", reason: "already_10pct" });
    expect(run({ pricing_model_version: LEGACY_MIGRATED_MODEL_VERSION })).toMatchObject({ eligibility: "excluded", reason: "already_migrated" });
    expect(run({ pricing_migrated_at: "2026-12-01" })).toMatchObject({ reason: "already_migrated" });
    expect(run({ pricing_model_version: PRICING_MODEL_VERSION_V2 })).toMatchObject({ eligibility: "review", reason: "already_9pct" });
    expect(run({ pricing_model_version: "manual" })).toMatchObject({ eligibility: "review", reason: "manual_price" });
    expect(run({ base_price_usd: 180 })).toMatchObject({ eligibility: "review", reason: "ambiguous_metadata" });
  });

  it("leaves pending edits and unapproved employee listings for review", () => {
    expect(run({ pending_data: { price_display_usd: 100 } })).toMatchObject({ eligibility: "review", reason: "pending_partner_edit" });
    expect(run({ listing_status: "AWAITING_APPROVAL" })).toMatchObject({ eligibility: "review", reason: "employee_listing_awaiting_approval" });
    expect(run({ listing_status: "PUBLISHED" }).eligibility).toBe("eligible");
  });

  it("excludes products with no price", () => {
    expect(run({ price_display_usd: null })).toMatchObject({ eligibility: "excluded", reason: "no_price" });
  });

  it("sends a sale price that would not stay below regular to review", () => {
    // 100 → 115 (111.11), 99 → 110 (110.00): still below. 100/100 → equal.
    expect(run({ price_display_usd: 100, sale_price_usd: 100 })).toMatchObject({ eligibility: "review", reason: "sale_not_below_regular" });
    // Distinct before, equal after rounding: 101 → 115 (112.22), 100 → 115 (111.11).
    expect(run({ price_display_usd: 101, sale_price_usd: 100 })).toMatchObject({ eligibility: "review", reason: "sale_not_below_regular" });
  });

  it("migrates options with their own price, and flags large increases on cheap items", () => {
    const d = run({ price_display_usd: 40 }, { options: [{ id: "o1", label: "Large", status: "available", price_usd: 60 }, { id: "o2", label: "Small", status: "available", price_usd: null }] });
    expect(d.eligibility).toBe("eligible");
    expect(d.newPrice).toBe(45); // 44.44 → 45 (12.5%)
    expect(d.options).toEqual([expect.objectContaining({ optionId: "o1", originalPrice: 60, newPrice: 70 })]); // 66.67 → 70
    expect(run({ price_display_usd: 20 }).flags.some((f) => f.startsWith("large_increase"))).toBe(true); // 22.22 → 25 (25%)
    expect(toApplyItem(d)).toMatchObject({ product_id: "p1", original_price: 40, new_price: 45, options: [{ option_id: "o1", original_price: 60, new_price: 70 }] });
  });
});
