import { expect, it } from "vitest";
import { estimateCogs } from "@/lib/estimated-cogs";

it("estimates from the imported price and counts pieces without one as missing, not free", () => {
  const p = (usd: number | null, vnd: number | null) => ({ acquisition_cost_usd: usd, imported_price_vnd: vnd });
  expect(estimateCogs([
    { quantity: 2, unit_cost_cents: 999, products: p(100, null) },   // $200, not the older order cost
    { quantity: 1, unit_cost_cents: null, products: p(null, 2_600_000) }, // $100 at 26,000
    { quantity: 1, unit_cost_cents: 5000, products: null },          // deleted product: cost saved on the order
    { quantity: null, unit_cost_cents: null, products: p(null, 0) }, // no price
  ], 26_000)).toEqual({ cents: 35_000, pieces: 5, missing: 1 });
});
