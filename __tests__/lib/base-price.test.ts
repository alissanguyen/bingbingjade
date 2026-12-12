import { describe, expect, it } from "vitest";
import { optionBaseColumns, resolveBasePrices, type SavedBasePrices } from "@/lib/pricing/base-price";
import { DEFAULT_PRICING_BUFFERS } from "@/lib/pricing/engine";

const buffers = DEFAULT_PRICING_BUFFERS;
const migrated: SavedBasePrices = { price: 1115, salePrice: 890, base: 1000, baseSource: "legacy_preserved", saleBase: 800, saleBaseSource: "legacy_preserved" };

describe("resolveBasePrices", () => {
  it("leaves a preserved base alone when the prices did not change (unrelated edit)", () => {
    const r = resolveBasePrices({ price: 1115, salePrice: 890, previous: migrated, buffers });
    expect(r.columns).toEqual({});
    expect(r.regular).toMatchObject({ base: 1000, source: "legacy_preserved", changed: false });
    expect(r.sale).toMatchObject({ base: 800, source: "legacy_preserved", changed: false });
  });

  it("keeps a legacy (no base) product without a base when its price is unchanged", () => {
    const legacy: SavedBasePrices = { price: 500, salePrice: null, base: null, baseSource: null, saleBase: null, saleBaseSource: null };
    expect(resolveBasePrices({ price: 500, salePrice: null, previous: legacy, buffers }).columns).toEqual({});
  });

  it("derives a base for a manually changed price (never leaves a stale base)", () => {
    const r = resolveBasePrices({ price: 1200, salePrice: 890, previous: migrated, buffers });
    expect(r.columns).toMatchObject({ base_price_usd: 1080, base_price_source: "derived", pricing_rounding_adjustment_usd: null });
    expect(r.columns.pricing_buffer_breakdown).toEqual(buffers);
    expect("sale_base_price_usd" in r.columns).toBe(false); // sale unchanged → untouched
  });

  it("uses the formula base when the price equals the suggestion", () => {
    const r = resolveBasePrices({ price: 1675, salePrice: null, formula: { baseSellingPrice: 1500, roundingAdjustment: 8.33 }, buffers });
    expect(r.columns).toMatchObject({ base_price_usd: 1500, base_price_source: "formula", pricing_rounding_adjustment_usd: 8.33 });
  });

  it("accepts an explicit base and validates it", () => {
    expect(resolveBasePrices({ price: 1115, salePrice: null, previous: migrated, explicitBase: 990, buffers }).columns)
      .toMatchObject({ base_price_usd: 990, base_price_source: "explicit" });
    expect(resolveBasePrices({ price: 1115, salePrice: null, explicitBase: 1200, buffers }).errors.length).toBe(1);
    expect(resolveBasePrices({ price: 1115, salePrice: null, explicitBase: Number.NaN, buffers }).errors.length).toBe(1);
    expect(resolveBasePrices({ price: null, salePrice: null, explicitBase: 100, buffers }).errors.length).toBe(1);
  });

  it("clears the base when a price is removed", () => {
    const r = resolveBasePrices({ price: 1115, salePrice: null, previous: migrated, buffers });
    expect(r.columns).toMatchObject({ sale_base_price_usd: null, sale_base_price_source: null });
  });

  it("derives a sale base independently of the regular base", () => {
    const r = resolveBasePrices({ price: 1115, salePrice: 950, previous: migrated, buffers });
    expect(r.columns).toMatchObject({ sale_base_price_usd: 855, sale_base_price_source: "derived" });
    expect("base_price_usd" in r.columns).toBe(false);
  });
});

describe("optionBaseColumns", () => {
  const prev = [{ label: "Size 52", size: 52, price_usd: 1115, base_price_usd: 1000, base_price_source: "legacy_preserved" as const, pricing_migrated_at: "2026-12-12T00:00:00Z", pricing_migration_run_id: "run-1" }];
  it("carries the base over when the same option keeps its price", () => {
    expect(optionBaseColumns({ label: "Size 52", size: 52, price_usd: 1115 }, prev, buffers))
      .toEqual({ base_price_usd: 1000, base_price_source: "legacy_preserved", pricing_migrated_at: "2026-12-12T00:00:00Z", pricing_migration_run_id: "run-1" });
  });
  it("derives a base when the option price changed", () => {
    expect(optionBaseColumns({ label: "Size 52", size: 52, price_usd: 1200 }, prev, buffers)).toEqual({ base_price_usd: 1080, base_price_source: "derived" });
  });
  it("stores nothing for options that inherit the product price", () => {
    expect(optionBaseColumns({ label: "Size 52", size: 52, price_usd: null }, prev, buffers)).toEqual({ base_price_usd: null, base_price_source: null });
  });
});
