/**
 * Estimated cost of goods for the Finance Snapshot (/accounting-admin) ONLY.
 *
 * Built from the imported price typed on each product, so it is rough: it
 * leaves out shipping, duties and batch costs, and older prices use a fixed
 * VND rate. Never use it for taxes or Full Detailed Accounting, and never
 * store it. Those read recorded costs (product_costs, order expense).
 */
import { resolveUnitCost, type ProductCostRow } from "@/lib/pricing/cost-snapshot";

export interface EstimateLine {
  quantity: number | null;
  unit_cost_cents: number | null;
  products: Omit<ProductCostRow, "id"> | null;
}

/** Pieces without an imported price are counted as missing, never as free. */
export function estimateCogs(lines: EstimateLine[], rate?: number): { cents: number; pieces: number; missing: number } {
  const out = { cents: 0, pieces: 0, missing: 0 };
  for (const l of lines) {
    const qty = l.quantity ?? 1;
    // The product's current imported price; if the product was deleted, the cost saved on the order.
    const unit = l.products ? resolveUnitCost({ id: "", ...l.products }, rate).unitCostCents : l.unit_cost_cents ?? 0;
    out.pieces += qty;
    if (unit > 0) out.cents += unit * qty; else out.missing += qty;
  }
  return out;
}
