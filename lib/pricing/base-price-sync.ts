/**
 * Server helper: after a route changes a product's regular / sale price
 * outside the add/edit forms (employee listing approval), bring its base
 * selling price in step using the product's own saved cost and the current
 * buffers. Unchanged prices keep their stored base.
 */

import "server-only";
import { resolveBasePrices, savedBasePricesFrom } from "./base-price";
import { formulaMatchFor, parseProductCostFields } from "./product-cost";
import { saveProductPricingColumns } from "./product-cost-store";
import { loadPricingSettings } from "./settings";

export async function syncBaseAfterPriceChange(
  productId: string,
  before: Record<string, unknown> | null,
  after: { price: number | null; salePrice: number | null }
): Promise<void> {
  try {
    const settings = await loadPricingSettings();
    const cost = before?.imported_currency
      ? parseProductCostFields((k) => {
          const map: Record<string, unknown> = {
            imported_currency: before.imported_currency,
            imported_amount: before.imported_amount,
            exchange_rate_vnd_per_usd: before.exchange_rate_vnd_per_usd,
            exchange_rate_cny_per_usd: before.exchange_rate_cny_per_usd,
          };
          return map[k] != null ? String(map[k]) : null;
        }, settings.rates)
      : null;
    const r = resolveBasePrices({
      price: after.price,
      salePrice: after.salePrice,
      previous: savedBasePricesFrom(before),
      formula: cost ? formulaMatchFor(after.price, cost, settings.buffers) : null,
      buffers: settings.buffers,
    });
    await saveProductPricingColumns(productId, r.columns);
  } catch (err) {
    console.error("[pricing] base price sync failed for", productId, err);
  }
}
