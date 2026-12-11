import { describe, it, expect } from "vitest";
import {
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_PRICING_BUFFERS,
  MARKUP_TIERS,
  PRICING_MODEL_VERSION,
  classifySavedPrice,
  convertImportedCost,
  getMarkupMultiplier,
  impliedVndPerCny,
  roundRetailPriceUp,
  suggestRetailPrice,
  totalBufferPct,
  validateBuffers,
  validateImportedAmount,
  validateRate,
} from "@/lib/pricing/engine";

const rates = DEFAULT_EXCHANGE_RATES;

describe("defaults", () => {
  it("uses 25,200 VND and 6.45 CNY per USD", () => {
    expect(rates).toEqual({ vndPerUsd: 25_200, cnyPerUsd: 6.45 });
  });
  it("uses 5% / 3.5% / 0.5% buffers = 9%", () => {
    expect(DEFAULT_PRICING_BUFFERS).toEqual({ transactionPct: 5, insurancePct: 3.5, taxProcessingPct: 0.5 });
    expect(totalBufferPct(DEFAULT_PRICING_BUFFERS)).toBe(9);
  });
  it("implies ≈3,906.98 VND per CNY (no independent CNY→VND rate)", () => {
    expect(impliedVndPerCny(rates)).toBe(3906.98);
  });
});

describe("markup tiers", () => {
  it("has the ten requested tiers", () => {
    expect(MARKUP_TIERS.map((t) => [t.minUsd, t.multiplier])).toEqual([
      [0, 3.0], [1000, 2.7], [2000, 2.5], [3000, 2.3], [4000, 2.0],
      [5000, 1.9], [6000, 1.85], [8000, 1.7], [15000, 1.6], [20000, 1.5],
    ]);
  });

  it.each([
    [0, 3.0], [0.01, 3.0], [999.99, 3.0],
    [1000, 2.7], [1999.99, 2.7],
    [2000, 2.5], [2999.99, 2.5],
    [3000, 2.3], [3999.99, 2.3],
    [4000, 2.0], [4999.99, 2.0],
    [5000, 1.9], [5999.99, 1.9],
    [6000, 1.85], [7999.99, 1.85],
    [8000, 1.7], [14999.99, 1.7],
    [15000, 1.6], [19999.99, 1.6],
    [20000, 1.5], [1_000_000, 1.5],
  ])("cost $%s → %s×", (cost, m) => {
    expect(getMarkupMultiplier(cost)).toBe(m);
    expect(getMarkupMultiplier(String(cost))).toBe(m);
  });

  it("never pushes a float just below a boundary into the next tier", () => {
    expect(getMarkupMultiplier(999.9999999999999)).toBe(3.0);
    expect(getMarkupMultiplier("999.99999999999999999")).toBe(3.0);
  });

  it("selects the tier from the UNROUNDED cost (₫25,199,999 ≈ $999.99996 → 3.00×)", () => {
    const r = suggestRetailPrice({ amount: 25_199_999, currency: "VND", rates });
    expect(r.ok && r.suggestion.multiplier).toBe(3.0);
    const exact = suggestRetailPrice({ amount: 25_200_000, currency: "VND", rates });
    expect(exact.ok && exact.suggestion.multiplier).toBe(2.7);
  });
});

describe("retail rounding — endings 25 / 49 / 75 / 99, always up", () => {
  it.each([
    [42, 49], [67, 75], [138, 149], [149, 149], [149.01, 175], [150, 175],
    [99.01, 125], [100, 125], [0.01, 25], [25, 25], [25.01, 49], [49, 49],
    [49.01, 75], [75, 75], [75.01, 99], [99, 99], [1648.35, 1649], [2967.03, 2975],
  ])("%s → %s", (input, expected) => {
    expect(roundRetailPriceUp(input)).toBe(expected);
  });

  it("is exact one cent below / at / above every ending across price levels", () => {
    for (const hundred of [0, 100, 1_000, 10_000, 100_000]) {
      for (const [i, ending] of [25, 49, 75, 99].entries()) {
        const at = hundred + ending;
        expect(roundRetailPriceUp((at - 0.01).toFixed(2))).toBe(at);
        expect(roundRetailPriceUp(at.toFixed(2))).toBe(at);
        const next = i < 3 ? hundred + [25, 49, 75, 99][i + 1] : hundred + 125;
        expect(roundRetailPriceUp((at + 0.01).toFixed(2))).toBe(next);
      }
    }
  });

  it("never rounds a fractional-cent price below itself", () => {
    expect(roundRetailPriceUp("149.0000001")).toBe(175);
    expect(roundRetailPriceUp("148.9999999")).toBe(149);
    expect(roundRetailPriceUp(99.000000000001)).toBe(125);
  });

  it("rejects non-positive and non-finite prices", () => {
    expect(() => roundRetailPriceUp(0)).toThrow();
    expect(() => roundRetailPriceUp(-5)).toThrow();
    expect(() => roundRetailPriceUp(Number.NaN)).toThrow();
    expect(() => roundRetailPriceUp(Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe("suggestRetailPrice — acceptance table", () => {
  it.each([
    [12_600_000, "VND", 500, 3.0, 1500, 1648.35, 1649],
    [3_225, "CNY", 500, 3.0, 1500, 1648.35, 1649],
    [25_200_000, "VND", 1000, 2.7, 2700, 2967.03, 2975],
    [50_400_000, "VND", 2000, 2.5, 5000, 5494.51, 5499],
    [19_350, "CNY", 3000, 2.3, 6900, 7582.42, 7599],
    [126_000_000, "VND", 5000, 1.9, 9500, 10439.56, 10449],
    [51_600, "CNY", 8000, 1.7, 13600, 14945.05, 14949],
    [504_000_000, "VND", 20000, 1.5, 30000, 32967.03, 32975],
  ] as const)("%s %s → $%s cost, %s×, $%s base, ≈$%s, suggested $%s", (amount, currency, cost, mult, base, unroundedUp, suggested) => {
    const r = suggestRetailPrice({ amount, currency, rates });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.suggestion;
    expect(s.costUsd).toBe(cost);
    expect(s.costUsdCents).toBe(cost * 100);
    expect(s.multiplier).toBe(mult);
    expect(s.baseSellingPrice).toBe(base);
    expect(s.unroundedRetailPrice).toBe(unroundedUp);
    expect(s.suggestedPrice).toBe(suggested);
    expect(s.totalBufferPct).toBe(9);
    expect(s.modelVersion).toBe(PRICING_MODEL_VERSION);
  });

  it("VND and CNY amounts with the same USD value produce the same suggestion", () => {
    const v = suggestRetailPrice({ amount: 12_600_000, currency: "VND", rates });
    const c = suggestRetailPrice({ amount: 3_225, currency: "CNY", rates });
    expect(v.ok && c.ok && v.suggestion.suggestedPrice === c.suggestion.suggestedPrice).toBe(true);
  });

  it("uses reverse calculation (÷0.91), not ×1.09", () => {
    const r = suggestRetailPrice({ amount: 12_600_000, currency: "VND", rates });
    // 1500 × 1.09 = 1635 → would round to 1649 too, so check the raw value.
    expect(r.ok && r.suggestion.unroundedRetailPrice).toBeGreaterThan(1635);
  });

  it("includes every buffer — changing any one changes the price", () => {
    const base = { amount: 12_600_000, currency: "VND" as const, rates };
    const none = suggestRetailPrice({ ...base, buffers: { transactionPct: 0, insurancePct: 0, taxProcessingPct: 0 } });
    expect(none.ok && none.suggestion.unroundedRetailPrice).toBe(1500);
    expect(none.ok && none.suggestion.suggestedPrice).toBe(1525);
    for (const k of ["transactionPct", "insurancePct", "taxProcessingPct"] as const) {
      const only = suggestRetailPrice({ ...base, buffers: { transactionPct: 0, insurancePct: 0, taxProcessingPct: 0, [k]: 9 } });
      expect(only.ok && only.suggestion.unroundedRetailPrice).toBe(1648.35);
    }
  });

  it("per-product rate overrides change the USD cost", () => {
    const r = suggestRetailPrice({ amount: 12_600_000, currency: "VND", rates: { vndPerUsd: 25_000, cnyPerUsd: 6.45 } });
    expect(r.ok && r.suggestion.costUsd).toBe(504);
  });

  it("the suggested price is never below the full-precision buffered price", () => {
    for (let vnd = 1_000_000; vnd < 600_000_000; vnd += 7_777_777) {
      const r = suggestRetailPrice({ amount: vnd, currency: "VND", rates });
      if (!r.ok) throw new Error(r.error);
      const exact = (vnd / 25_200) * r.suggestion.multiplier / 0.91;
      expect(r.suggestion.suggestedPrice).toBeGreaterThanOrEqual(exact - 1e-9);
      expect(r.suggestion.suggestedPrice - exact).toBeLessThan(51);
      expect([25, 49, 75, 99]).toContain(r.suggestion.suggestedPrice % 100);
    }
  });

  it("rejects invalid inputs", () => {
    expect(suggestRetailPrice({ amount: 0, currency: "VND", rates }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: -1, currency: "CNY", rates }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: "abc", currency: "CNY", rates }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: 100.5, currency: "VND", rates }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: 100, currency: "VND", rates: { vndPerUsd: 0, cnyPerUsd: 6.45 } }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: 100, currency: "CNY", rates: { vndPerUsd: 25200, cnyPerUsd: -1 } }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: 100, currency: "CNY", rates: { vndPerUsd: 25200, cnyPerUsd: Number.NaN } }).ok).toBe(false);
    expect(suggestRetailPrice({ amount: 100, currency: "CNY", rates, buffers: { transactionPct: 60, insurancePct: 0, taxProcessingPct: 0 } }).ok).toBe(false);
  });
});

describe("conversion", () => {
  it("VND → USD", () => {
    expect(convertImportedCost(12_600_000, "VND", rates)).toMatchObject({ costUsd: 500, costUsdCents: 50000, equivalentVnd: 12_600_000 });
  });
  it("CNY → USD and VND equivalent, directly from the original amount", () => {
    const c = convertImportedCost("3225", "CNY", rates)!;
    expect(c.costUsdCents).toBe(50000);
    expect(c.equivalentVnd).toBe(12_600_000);
    const d = convertImportedCost("100.55", "CNY", rates)!;
    expect(d.costUsdCents).toBe(1559); // 15.5891… → $15.59
    expect(d.equivalentVnd).toBe(392_847); // 100.55 / 6.45 × 25200 = 392,846.5 → half-up
  });
  it("validates amounts and rates", () => {
    expect(validateImportedAmount("12.34", "CNY")).toBeNull();
    expect(validateImportedAmount("12.345", "CNY")).not.toBeNull();
    expect(validateImportedAmount("12.5", "VND")).not.toBeNull();
    expect(validateImportedAmount("0", "VND")).not.toBeNull();
    expect(validateRate("0")).not.toBeNull();
    expect(validateRate("-3")).not.toBeNull();
    expect(validateRate("Infinity")).not.toBeNull();
    expect(validateRate("6.45")).toBeNull();
    expect(validateBuffers(DEFAULT_PRICING_BUFFERS)).toEqual([]);
    expect(validateBuffers({ transactionPct: -1, insurancePct: 0, taxProcessingPct: 0 }).length).toBe(1);
  });
});

describe("classifySavedPrice", () => {
  const s = suggestRetailPrice({ amount: 12_600_000, currency: "VND", rates });
  const sug = s.ok ? s.suggestion : null;
  it("formula only when the saved price equals the server's suggestion", () => {
    expect(classifySavedPrice(1649, sug)).toBe(PRICING_MODEL_VERSION);
    expect(classifySavedPrice(1650, sug)).toBe("manual");
    expect(classifySavedPrice(1650, null)).toBe("manual");
    expect(classifySavedPrice(null, sug)).toBeNull();
  });
});
