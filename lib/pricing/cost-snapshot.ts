/**
 * Acquisition-cost snapshot for order lines — the ONE place COGS is derived
 * from a product's cost at the moment an order is created. Checkout (the
 * zero-balance path) and the Stripe webhook both go through
 * finalizeProductOrder, which calls this; neither recalculates cost itself.
 *
 * Precedence per product:
 *   1. products.acquisition_cost_usd — converted at the rate saved on the
 *      product when its cost was entered (new pricing engine).
 *   2. Legacy fallback: imported_price_vnd ÷ VND_PER_USD_RATE (default
 *      26,000) — exactly the calculation the webhook has always used, so a
 *      legacy product sold after this release gets the same COGS it would
 *      have gotten before. It is NOT re-based onto the new 25,200 default,
 *      and the line is tagged 'legacy_vnd_estimate' for optional review.
 *   3. No cost recorded → 0, tagged 'none' (unchanged behavior).
 *
 * The result is written to order_items.unit_cost_cents and summed into
 * orders.cogs_cents once, at order creation. Later edits to a product's cost
 * or to the global exchange rates never touch those snapshots.
 */

export type CostBasis = "acquisition_cost_usd" | "legacy_vnd_estimate" | "none";

export interface ProductCostRow {
  id: string;
  acquisition_cost_usd?: number | string | null;
  imported_price_vnd?: number | string | null;
}

export interface UnitCost {
  unitCostCents: number;
  basis: CostBasis;
}

/** Legacy VND→USD rate for products without a saved USD cost. Server env, documented in README. */
export function legacyVndPerUsd(): number {
  const n = Number(process.env.VND_PER_USD_RATE);
  return Number.isFinite(n) && n > 0 ? n : 26_000;
}

export function resolveUnitCost(row: ProductCostRow | null | undefined, legacyRate = legacyVndPerUsd()): UnitCost {
  if (!row) return { unitCostCents: 0, basis: "none" };
  const usd = row.acquisition_cost_usd == null || row.acquisition_cost_usd === "" ? null : Number(row.acquisition_cost_usd);
  if (usd !== null && Number.isFinite(usd) && usd >= 0) {
    return { unitCostCents: Math.round(usd * 100), basis: "acquisition_cost_usd" };
  }
  const vnd = row.imported_price_vnd == null ? 0 : Number(row.imported_price_vnd);
  if (Number.isFinite(vnd) && vnd > 0) {
    // Same expression the webhook used before this release (Math.round of the cents value).
    return { unitCostCents: Math.round((vnd / legacyRate) * 100), basis: "legacy_vnd_estimate" };
  }
  return { unitCostCents: 0, basis: "none" };
}

/** Per-line costs (one entry per order line, same order as `productIds`) and their sum. */
export function snapshotLineCosts(
  productIds: string[],
  rows: ProductCostRow[],
  legacyRate = legacyVndPerUsd()
): { lines: UnitCost[]; cogsCents: number } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lines = productIds.map((id) => resolveUnitCost(byId.get(id), legacyRate));
  return { lines, cogsCents: lines.reduce((s, l) => s + l.unitCostCents, 0) };
}

/**
 * Load cost rows for products (server only — caller passes the admin client
 * so this module stays importable from tests). Falls back to the legacy
 * column alone if migration_139 has not been applied yet.
 */
export async function loadProductCostRows(
  client: { from: (t: string) => { select: (c: string) => { in: (col: string, ids: string[]) => PromiseLike<{ data: unknown[] | null; error: unknown }> } } },
  productIds: string[]
): Promise<ProductCostRow[]> {
  if (productIds.length === 0) return [];
  const ids = [...new Set(productIds)];
  const full = await client.from("products").select("id, acquisition_cost_usd, imported_price_vnd").in("id", ids);
  if (!full.error) return (full.data ?? []) as ProductCostRow[];
  const legacy = await client.from("products").select("id, imported_price_vnd").in("id", ids);
  return (legacy.data ?? []) as ProductCostRow[];
}
