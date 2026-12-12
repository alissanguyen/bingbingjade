/**
 * Product acquisition cost — parsing and validation of the add/edit form's
 * cost fields, done on the SERVER with the shared pricing engine. Pure (no
 * I/O) so it is unit-tested; lib/pricing/product-cost-store.ts persists it.
 *
 * Form fields (all optional — a product may have no recorded cost):
 *   imported_currency            "VND" | "CNY"
 *   imported_amount              amount in that currency (VND whole dong, CNY ≤ 2 dp)
 *   exchange_rate_vnd_per_usd    the rates the admin used for this product
 *   exchange_rate_cny_per_usd      (defaults or a per-product override)
 *   cost_dirty                   "true" when the edit form's cost section was changed
 *
 * What is stored for a product with a cost:
 *   imported_price_vnd   VND equivalent (kept for every existing report). For a
 *                        CNY cost: amount ÷ CNY rate × VND rate, whole dong.
 *   imported_amount / imported_currency / both rates
 *   acquisition_cost_usd the USD cost at the product's own rates (COGS source
 *                        for future order lines — lib/pricing/cost-snapshot.ts)
 *   pricing_model_version  formula version only when the saved Display Price
 *                        equals a fresh server-side suggestion; otherwise
 *                        "manual". Existing products keep whatever they had
 *                        unless their price or cost actually changes.
 */

import {
  classifySavedPrice,
  convertImportedCost,
  isImportedCurrency,
  suggestRetailPrice,
  validateImportedAmount,
  validateRate,
  PRICING_MODEL_VERSION,
  type ExchangeRates,
  type ImportedCurrency,
  type PricingBuffers,
  type PricingModelVersion,
  type PriceSuggestion,
} from "./engine";

export interface ProductCostColumns {
  imported_amount: number;
  imported_currency: ImportedCurrency;
  exchange_rate_vnd_per_usd: number;
  exchange_rate_cny_per_usd: number;
  acquisition_cost_usd: number;
  cost_recorded_at: string;
}

export interface PricingVersionColumns {
  pricing_model_version: PricingModelVersion | null;
  pricing_markup_multiplier: number | null;
  pricing_buffer_pct: number | null;
}

export type ParsedProductCost =
  | { ok: true; present: false }
  | { ok: true; present: true; importedPriceVnd: number; columns: ProductCostColumns; rates: ExchangeRates; currency: ImportedCurrency; amount: number }
  | { ok: false; error: string };

type Getter = (key: string) => FormDataEntryValue | null;

function str(v: FormDataEntryValue | null): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * Parse the cost fields. `defaultRates` (server settings) fill in a rate the
 * form didn't send. A legacy client that only sends `imported_price_vnd` is
 * treated as a VND cost at the default VND rate.
 */
export function parseProductCostFields(get: Getter, defaultRates: ExchangeRates, now = new Date()): ParsedProductCost {
  let currency = str(get("imported_currency")).toUpperCase();
  let amountRaw = str(get("imported_amount")).replace(/,/g, "");
  if (!amountRaw) {
    const legacyVnd = str(get("imported_price_vnd")).replace(/,/g, "");
    if (!legacyVnd || Number(legacyVnd) === 0) return { ok: true, present: false };
    currency = "VND";
    amountRaw = legacyVnd;
  }
  if (!isImportedCurrency(currency)) return { ok: false, error: "Select VND or CNY for the imported cost." };
  const amountErr = validateImportedAmount(amountRaw, currency);
  if (amountErr) return { ok: false, error: amountErr };

  const rateOf = (key: string, fallback: number, label: string): number | string => {
    const raw = str(get(key));
    if (!raw) return fallback;
    const err = validateRate(raw, label);
    return err ?? Number(raw);
  };
  const vnd = rateOf("exchange_rate_vnd_per_usd", defaultRates.vndPerUsd, "USD/VND rate");
  if (typeof vnd === "string") return { ok: false, error: vnd };
  const cny = rateOf("exchange_rate_cny_per_usd", defaultRates.cnyPerUsd, "USD/CNY rate");
  if (typeof cny === "string") return { ok: false, error: cny };
  const rates = { vndPerUsd: vnd, cnyPerUsd: cny };

  const converted = convertImportedCost(amountRaw, currency, rates);
  if (!converted) return { ok: false, error: "Could not convert the imported cost." };

  return {
    ok: true,
    present: true,
    importedPriceVnd: converted.equivalentVnd,
    currency,
    amount: Number(amountRaw),
    rates,
    columns: {
      imported_amount: Number(amountRaw),
      imported_currency: currency,
      exchange_rate_vnd_per_usd: rates.vndPerUsd,
      exchange_rate_cny_per_usd: rates.cnyPerUsd,
      acquisition_cost_usd: converted.costUsdCents / 100,
      cost_recorded_at: now.toISOString(),
    },
  };
}

/**
 * Pricing version for a saved Display Price: the formula version only when
 * the price equals a fresh server-side suggestion from this product's cost,
 * rates and the current buffers; otherwise "manual". Null when no price.
 */
export function pricingVersionFor(
  displayPrice: number | null,
  cost: ParsedProductCost,
  buffers: PricingBuffers
): PricingVersionColumns {
  let suggestion: PriceSuggestion | null = null;
  if (cost.ok && cost.present) {
    const r = suggestRetailPrice({ amount: cost.amount, currency: cost.currency, rates: cost.rates, buffers });
    if (r.ok) suggestion = r.suggestion;
  }
  const version = classifySavedPrice(displayPrice, suggestion);
  const formula = version === PRICING_MODEL_VERSION && suggestion;
  return {
    pricing_model_version: version,
    pricing_markup_multiplier: formula ? suggestion!.multiplier : null,
    pricing_buffer_pct: formula ? suggestion!.totalBufferPct : null,
  };
}

/**
 * The fresh server-side suggestion a saved price matches, if any — the
 * formula base selling price behind it. Null for manual / unmatched prices.
 */
export function formulaMatchFor(
  displayPrice: number | null,
  cost: ParsedProductCost,
  buffers: PricingBuffers
): { baseSellingPrice: number; roundingAdjustment: number } | null {
  if (displayPrice == null || !cost.ok || !cost.present) return null;
  const r = suggestRetailPrice({ amount: cost.amount, currency: cost.currency, rates: cost.rates, buffers });
  if (!r.ok || classifySavedPrice(displayPrice, r.suggestion) !== PRICING_MODEL_VERSION) return null;
  return { baseSellingPrice: r.suggestion.baseSellingPrice, roundingAdjustment: r.suggestion.roundingAdjustment };
}
