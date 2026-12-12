import { describe, it, expect } from "vitest";
import { formulaMatchFor, parseProductCostFields, pricingVersionFor } from "@/lib/pricing/product-cost";
import { DEFAULT_PRICING_SETTINGS, PRICING_MODEL_VERSION } from "@/lib/pricing/engine";

const rates = DEFAULT_PRICING_SETTINGS.rates;
const buffers = DEFAULT_PRICING_SETTINGS.buffers;
const get = (m: Record<string, string>) => (k: string) => m[k] ?? null;
const NOW = new Date("2026-12-10T00:00:00Z");

describe("parseProductCostFields", () => {
  it("VND cost: stored as entered, USD cost at the product's rate", () => {
    const r = parseProductCostFields(get({ imported_currency: "VND", imported_amount: "12,600,000" }), rates, NOW);
    expect(r).toMatchObject({ ok: true, present: true, importedPriceVnd: 12_600_000 });
    if (r.ok && r.present) {
      expect(r.columns).toEqual({
        imported_amount: 12_600_000, imported_currency: "VND",
        exchange_rate_vnd_per_usd: 25200, exchange_rate_cny_per_usd: 6.45,
        acquisition_cost_usd: 500, cost_recorded_at: NOW.toISOString(),
      });
    }
  });

  it("CNY cost: VND equivalent goes through USD; per-product rate overrides are honored", () => {
    const r = parseProductCostFields(get({ imported_currency: "CNY", imported_amount: "3225", exchange_rate_cny_per_usd: "6.45", exchange_rate_vnd_per_usd: "25200" }), rates);
    expect(r).toMatchObject({ ok: true, present: true, importedPriceVnd: 12_600_000 });
    const o = parseProductCostFields(get({ imported_currency: "CNY", imported_amount: "700", exchange_rate_cny_per_usd: "7" }), rates);
    expect(o.ok && o.present && o.columns.acquisition_cost_usd).toBe(100);
  });

  it("no cost is fine; a legacy client sending imported_price_vnd is read as VND", () => {
    expect(parseProductCostFields(get({}), rates)).toEqual({ ok: true, present: false });
    expect(parseProductCostFields(get({ imported_price_vnd: "0" }), rates)).toEqual({ ok: true, present: false });
    expect(parseProductCostFields(get({ imported_price_vnd: "2520000" }), rates)).toMatchObject({ ok: true, present: true, importedPriceVnd: 2_520_000 });
  });

  it("rejects invalid input instead of guessing", () => {
    expect(parseProductCostFields(get({ imported_currency: "USD", imported_amount: "5" }), rates).ok).toBe(false);
    expect(parseProductCostFields(get({ imported_currency: "VND", imported_amount: "100.5" }), rates).ok).toBe(false);
    expect(parseProductCostFields(get({ imported_currency: "CNY", imported_amount: "-1" }), rates).ok).toBe(false);
    expect(parseProductCostFields(get({ imported_currency: "VND", imported_amount: "1000", exchange_rate_vnd_per_usd: "0" }), rates).ok).toBe(false);
  });
});

describe("pricingVersionFor", () => {
  const cost = parseProductCostFields(get({ imported_currency: "VND", imported_amount: "12600000" }), rates);
  it("formula version only when the saved price equals the server's suggestion", () => {
    expect(pricingVersionFor(1675, cost, buffers)).toEqual({ pricing_model_version: PRICING_MODEL_VERSION, pricing_markup_multiplier: 3, pricing_buffer_pct: 10 });
    expect(pricingVersionFor(1649, cost, buffers)).toEqual({ pricing_model_version: "manual", pricing_markup_multiplier: null, pricing_buffer_pct: null });
  });
  it("manual without a cost; nothing when there is no price", () => {
    expect(pricingVersionFor(1649, { ok: true, present: false }, buffers).pricing_model_version).toBe("manual");
    expect(pricingVersionFor(null, cost, buffers).pricing_model_version).toBeNull();
  });
});

describe("formulaMatchFor", () => {
  const get = (m: Record<string, string>) => (k: string) => m[k] ?? null;
  const cost = parseProductCostFields(get({ imported_currency: "VND", imported_amount: "12600000" }), DEFAULT_PRICING_SETTINGS.rates);
  it("returns the formula base only for the exact suggested price", () => {
    expect(formulaMatchFor(1675, cost, DEFAULT_PRICING_SETTINGS.buffers)).toEqual({ baseSellingPrice: 1500, roundingAdjustment: 8.33 });
    expect(formulaMatchFor(1649, cost, DEFAULT_PRICING_SETTINGS.buffers)).toBeNull();
    expect(formulaMatchFor(1675, { ok: true, present: false }, DEFAULT_PRICING_SETTINGS.buffers)).toBeNull();
  });
});
