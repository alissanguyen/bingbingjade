/**
 * Load the product / option pricing rows an order-line snapshot needs, and
 * build the snapshot columns. Tolerates migration_140 not being applied
 * (returns no columns, so inserts behave exactly as before).
 */

import { buildLinePricingSnapshots, type LinePricingColumns, type OptionPricingRow, type ProductPricingRow, type SnapshotLine } from "./line-revenue";

type Client = {
  from: (t: string) => { select: (c: string) => { in: (col: string, ids: string[]) => PromiseLike<{ data: unknown[] | null; error: unknown }> } };
};

export const LINE_PRICING_COLUMNS = [
  "pricing_retail_price_usd", "pricing_base_price_usd", "pricing_basis", "pricing_model_version", "pricing_buffer_pct",
  "pricing_buffer_breakdown", "merchandise_discount_cents", "merchandise_net_cents", "adjusted_merchandise_cents",
] as const;

export async function snapshotLinePricing(
  client: Client,
  lines: SnapshotLine[],
  merchandiseDiscountCents: number
): Promise<(LinePricingColumns | Record<string, never>)[]> {
  try {
    const productIds = [...new Set(lines.map((l) => l.productId).filter((x): x is string => !!x))];
    const optionIds = [...new Set(lines.map((l) => l.optionId).filter((x): x is string => !!x))];
    const [p, o] = await Promise.all([
      productIds.length
        ? client.from("products").select("id, price_display_usd, sale_price_usd, base_price_usd, sale_base_price_usd, pricing_model_version, pricing_buffer_pct, pricing_buffer_breakdown").in("id", productIds)
        : Promise.resolve({ data: [], error: null }),
      optionIds.length
        ? client.from("product_options").select("id, price_usd, base_price_usd").in("id", optionIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (p.error || o.error) return lines.map(() => ({})); // migration_140 not applied
    return buildLinePricingSnapshots(lines, (p.data ?? []) as ProductPricingRow[], (o.data ?? []) as OptionPricingRow[], merchandiseDiscountCents);
  } catch (err) {
    console.error("[pricing] line pricing snapshot failed (non-fatal):", err);
    return lines.map(() => ({}));
  }
}
