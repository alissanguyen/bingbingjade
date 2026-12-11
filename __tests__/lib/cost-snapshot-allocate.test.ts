import { describe, it, expect } from "vitest";
import { resolveUnitCost, snapshotLineCosts } from "@/lib/pricing/cost-snapshot";
import { allocateProportionally } from "@/lib/checkout/allocate";

describe("order-line cost snapshot", () => {
  it("uses the product's recorded USD acquisition cost when present", () => {
    expect(resolveUnitCost({ id: "p", acquisition_cost_usd: 500, imported_price_vnd: 99_000_000 }, 26000))
      .toEqual({ unitCostCents: 50000, basis: "acquisition_cost_usd" });
  });

  it("legacy products keep the exact pre-change estimate (VND ÷ legacy rate), tagged for review", () => {
    // 13,000,000 ₫ at the legacy 26,000 → $500.00 — identical to the old webhook math.
    expect(resolveUnitCost({ id: "p", imported_price_vnd: 13_000_000 }, 26000))
      .toEqual({ unitCostCents: 50000, basis: "legacy_vnd_estimate" });
  });

  it("never invents a cost", () => {
    expect(resolveUnitCost({ id: "p" }, 26000)).toEqual({ unitCostCents: 0, basis: "none" });
    expect(resolveUnitCost(null, 26000)).toEqual({ unitCostCents: 0, basis: "none" });
  });

  it("sums per-line snapshots in cart order", () => {
    const r = snapshotLineCosts(["a", "b", "a"], [
      { id: "a", acquisition_cost_usd: 10 },
      { id: "b", imported_price_vnd: 2_600_000 },
    ], 26000);
    expect(r.lines.map((l) => l.unitCostCents)).toEqual([1000, 10000, 1000]);
    expect(r.cogsCents).toBe(12000);
  });
});

describe("allocateProportionally", () => {
  it("splits a discount exactly across lines", () => {
    const out = allocateProportionally([10000, 5000, 5000], 1001);
    expect(out.reduce((s, c) => s + c, 0)).toBe(20000 - 1001);
    expect(out.every((c) => c >= 0)).toBe(true);
  });
  it("caps at the total and leaves lines unchanged for no discount", () => {
    expect(allocateProportionally([100, 200], 1000)).toEqual([0, 0]);
    expect(allocateProportionally([100, 200], 0)).toEqual([100, 200]);
  });
});
