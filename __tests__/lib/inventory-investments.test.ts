/**
 * Inventory Investments — financial engine tests.
 *
 * Covers currency conversion (CNY 6.45 / VND 25,000 / USD), shared-cost
 * allocation reconciliation, pricing calculator formulas, chronological
 * capital-recovery reconstruction (incl. reversal after refunds), order-line
 * attribution, and the realized-vs-projected split.
 */

import { describe, it, expect } from "vitest";
import {
  convertToUsdCents, tryConvertToUsdCents, validateExchangeRate, validateAmount, goodsCost,
  allocateCents, allocateSharedExpenses, toCents, toScaled,
} from "@/lib/inventory-investments/money";
import { calculatePricing } from "@/lib/inventory-investments/pricing";
import { computeRecovery, agingBucket, median, daysBetween } from "@/lib/inventory-investments/recovery";
import { attributeToProducts, rowProceeds } from "@/lib/inventory-investments/attribution";
import {
  computeItems, computeInvestments, aggregate, agingReport, reconcileCosts, computeTrips, deriveStatus,
  type RawInvItem, type RawInvBatch, type RawProduct,
} from "@/lib/inventory-investments/metrics";
import type { ReportRow } from "@/lib/sales-report/types";

// ── Fixtures ────────────────────────────────────────────────────────────────

function item(p: Partial<RawInvItem> & { id: string }): RawInvItem {
  return {
    batch_id: null, product_id: null, inventory_code: null, item_name: p.id, category: null, sourcing_trip_id: null,
    purchase_date: "2026-01-01", received_date: null, country: null, vendor: null, purchase_currency: null,
    purchase_price_original: null, exchange_rate: null, actual_usd_cost: null, assigned_inventory_cost_usd: 0,
    item_expense_usd: 0, manual_shared_allocation_usd: null, planned_retail_price_usd: null, target_margin_pct: null,
    disposition: null, disposition_date: null, disposition_recovery_usd: 0, certificate_id: null, notes: null,
    archived_at: null, created_at: "2026-01-01T00:00:00Z",
    ...p,
  };
}

function batch(p: Partial<RawInvBatch> & { id: string }): RawInvBatch {
  return {
    name: p.id, batch_code: null, vendor: null, country: null, sourcing_type: "supplier_batch", sourcing_trip_id: null,
    status: "received", purchase_date: "2026-01-01", received_date: "2026-01-10", goods_cost_usd: 0, freight_cost_usd: 0,
    insurance_cost_usd: 0, duties_cost_usd: 0, certification_cost_usd: 0, misc_cost_usd: 0, total_batch_cost_usd: 0,
    partner_payment_usd: 0, payment_to_partner_usd: 0, item_count: null, shared_expense_allocation_method: "proportional",
    archived_at: null, created_at: "2026-01-01T00:00:00Z",
    ...p,
  };
}

function product(p: Partial<RawProduct> & { id: string }): RawProduct {
  return {
    name: p.id, public_id: null, slug: null, status: "available", category: "bangle", price_display_usd: 0,
    sale_price_usd: null, created_at: "2026-01-15T00:00:00Z", published_at: null, is_published: true,
    ...p,
  };
}

function row(p: Partial<ReportRow> & { eventId: string; orderId: string; type: ReportRow["type"] }): ReportRow {
  return {
    orderNumber: null, transactionId: null, originalOrderDate: null, transactionDate: "2026-02-01T18:00:00Z",
    orderStatusKey: null, orderStatus: "", paymentStatus: "", paymentMethodKey: "stripe", paymentMethod: "Card",
    refundMethod: null, currency: "usd", products: "", skus: "", quantity: null, location: null,
    destination: { country: null, state: null, city: null, postal: null },
    productSubtotal: null, discount: null, productRevenue: null, shipping: null, insurance: null,
    customerFeeCharged: null, customerFeeRefunded: null, netCustomerFee: null, otherRevenue: null, revenueExTax: null,
    taxable: "No", taxableAmount: null, salesTax: null, taxJurisdiction: null, taxRate: null, totalInclTax: null,
    storeCreditUsed: 0, depositsApplied: 0, paymentIn: 0, paymentOut: 0, stripeFee: null, otherProcessorFee: null,
    feeReversal: null, netProcessingFee: 0, feeRecoveryDiff: null, disputeAmount: 0, disputeFee: 0, retainedFee: null,
    netCash: null, netProceedsExTax: null, refundId: null, refundDate: null, refundReason: null, refundedProduct: null,
    refundedShipping: null, refundedTax: null, totalRefund: null, flags: [], note: "", stripeReconciled: false,
    ...p,
  };
}

const NO_SELLING = { variableSellingPct: 0, fixedSellingCents: 0 };
const TODAY = "2026-06-01";

// ── Currency conversion ─────────────────────────────────────────────────────

describe("currency conversion", () => {
  it("CNY at 6.45", () => {
    expect(convertToUsdCents(1000, "CNY", 6.45)).toBe(15504); // $155.04
    expect(convertToUsdCents(1200, "CNY", 6.45)).toBe(18605); // $186.05
  });

  it("VND at 25,000", () => {
    expect(convertToUsdCents(2_500_000, "VND", 25_000)).toBe(10000); // $100.00
    expect(convertToUsdCents("2,500,000", "VND", "25000")).toBe(10000);
  });

  it("USD passes through unchanged regardless of rate", () => {
    expect(convertToUsdCents(123.45, "USD", 1)).toBe(12345);
    expect(convertToUsdCents(123.45, "USD", 999)).toBe(12345);
  });

  it("per-purchase rate override", () => {
    expect(convertToUsdCents(1000, "CNY", 7.1)).toBe(14085); // 140.845… → 140.85
  });

  it("is exact where floating point would drift", () => {
    // 0.1 + 0.2 style traps: 3 CNY @ 6.45 = 0.4651… → 0.47
    expect(convertToUsdCents(3, "CNY", 6.45)).toBe(47);
    expect(convertToUsdCents(0.29, "USD", 1)).toBe(29);
    expect(toScaled(1.005, 2)).toBe(BigInt(101)); // half-up, not 100
    expect(toCents("19.999")).toBe(2000);
  });

  it("rejects invalid, zero and negative rates", () => {
    expect(validateExchangeRate(0)).not.toBeNull();
    expect(validateExchangeRate(-6.45)).not.toBeNull();
    expect(validateExchangeRate("abc")).not.toBeNull();
    expect(validateExchangeRate(Infinity)).not.toBeNull();
    expect(validateExchangeRate(6.45)).toBeNull();
    expect(validateExchangeRate(6.45, "USD")).not.toBeNull();
    expect(validateAmount(-1)).not.toBeNull();
    expect(() => convertToUsdCents(100, "CNY", 0)).toThrow();
    expect(tryConvertToUsdCents(100, "CNY", -1)).toBeNull();
    expect(tryConvertToUsdCents(100, "EUR", 1)).toBeNull();
  });

  it("actual USD override wins but the converted estimate and original are kept", () => {
    const g = goodsCost({ purchase_price_original: 1000, purchase_currency: "CNY", exchange_rate: 6.45, actual_usd_cost: 150, assigned_inventory_cost_usd: 0 });
    expect(g).toEqual({ cents: 15000, basis: "actual_usd", convertedCents: 15504 });
  });

  it("historical rate on the row is used — a new global default can't change it", () => {
    const stored = { purchase_price_original: 1000, purchase_currency: "CNY", exchange_rate: 6.45, actual_usd_cost: null, assigned_inventory_cost_usd: null };
    // Global default later changes to 7.2 — the row still carries 6.45.
    expect(goodsCost(stored).cents).toBe(15504);
  });

  it("legacy supplier rows keep their assigned cost", () => {
    expect(goodsCost({ purchase_price_original: null, purchase_currency: null, exchange_rate: null, actual_usd_cost: null, assigned_inventory_cost_usd: "412.50" }))
      .toEqual({ cents: 41250, basis: "assigned", convertedCents: null });
  });

  it("mixed currencies within one batch convert per item", () => {
    const items = [
      item({ id: "a", batch_id: "b", purchase_currency: "CNY", purchase_price_original: 1000, exchange_rate: 6.45 }),
      item({ id: "c", batch_id: "b", purchase_currency: "VND", purchase_price_original: 2_500_000, exchange_rate: 25000 }),
      item({ id: "d", batch_id: "b", purchase_currency: "USD", purchase_price_original: 50, exchange_rate: 1 }),
    ];
    const computed = computeItems({
      items, batches: [batch({ id: "b", sourcing_type: "self_sourced_batch" })], products: [], expenses: [],
      attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    expect(computed.map((i) => i.goodsCents)).toEqual([15504, 10000, 5000]);
  });
});

// ── Allocation ──────────────────────────────────────────────────────────────

describe("expense allocation", () => {
  it("equal split reconciles to the cent", () => {
    const parts = allocateCents(10000, [1, 1, 1]);
    expect(parts.reduce((s, x) => s + x, 0)).toBe(10000);
    expect(parts).toEqual([3334, 3333, 3333]);
  });

  it("proportional split by goods cost reconciles", () => {
    const r = allocateSharedExpenses(10001, [{ goodsCents: 100, manualCents: null }, { goodsCents: 200, manualCents: null }, { goodsCents: 700, manualCents: null }], "proportional");
    expect(r.perItem.reduce((s, x) => s + x, 0)).toBe(10001);
    expect(r.unallocated).toBe(0);
    expect(r.perItem[2]).toBeGreaterThan(r.perItem[1]);
  });

  it("manual allocation reports the unallocated remainder", () => {
    const r = allocateSharedExpenses(10000, [{ goodsCents: 1, manualCents: 3000 }, { goodsCents: 1, manualCents: 2000 }], "manual");
    expect(r.allocated).toBe(5000);
    expect(r.unallocated).toBe(5000);
    expect(r.overAllocated).toBe(false);
  });

  it("flags manual over-allocation instead of hiding it", () => {
    const r = allocateSharedExpenses(1000, [{ goodsCents: 1, manualCents: 800 }, { goodsCents: 1, manualCents: 800 }], "manual");
    expect(r.overAllocated).toBe(true);
    expect(r.unallocated).toBe(-600);
  });

  it("zero weights fall back to equal", () => {
    expect(allocateCents(100, [0, 0])).toEqual([50, 50]);
  });

  it("self-sourced batch: shared costs not double counted; direct item costs added once", () => {
    const b = batch({ id: "b", sourcing_type: "self_sourced_batch", freight_cost_usd: 30, duties_cost_usd: 10, shared_expense_allocation_method: "equal" });
    const items = [
      item({ id: "x", batch_id: "b", purchase_currency: "USD", purchase_price_original: 100, exchange_rate: 1 }),
      item({ id: "y", batch_id: "b", purchase_currency: "USD", purchase_price_original: 300, exchange_rate: 1 }),
    ];
    const computed = computeItems({
      items, batches: [b], products: [],
      expenses: [
        { item_id: "x", classification: "capitalized", amount_usd: 15 },
        { item_id: "x", classification: "selling", amount_usd: 5 },
        { item_id: "y", classification: "operating", amount_usd: 99 },
      ],
      attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    expect(computed.find((i) => i.id === "x")?.landedCents).toBe(10000 + 2000 + 1500);
    expect(computed.find((i) => i.id === "y")?.landedCents).toBe(30000 + 2000);
    expect(computed.find((i) => i.id === "x")?.sellingExpenseCents).toBe(500);
    const [inv] = computeInvestments([b], computed, NO_SELLING, TODAY);
    // goods 400 + shared 40 + direct 15 = 455 — operating expense excluded
    expect(inv.investmentCents).toBe(45500);
    expect(reconcileCosts(inv, computed).differenceCents).toBe(0);
  });
});

// ── Pricing calculator ─────────────────────────────────────────────────────

describe("pricing calculator", () => {
  it("computes contribution, margin, ROI, multiplier and suggestion", () => {
    const r = calculatePricing({ landedCostCents: 20000, retailPriceCents: 60000, targetMarginPct: 50, variableSellingPct: 3, fixedSellingCents: 1000 });
    expect(r.sellingExpenseCents).toBe(1800 + 1000);
    expect(r.contributionProfitCents).toBe(60000 - 20000 - 2800);
    expect(r.contributionMarginPct).toBeCloseTo(62, 5);
    expect(r.roiPct).toBeCloseTo(186, 5);
    expect(r.multiplier).toBe(3);
    expect(r.breakEvenPriceCents).toBe(Math.ceil(21000 / 0.97));
    expect(r.suggestedPriceCents).toBe(Math.ceil(21000 / 0.47));
    expect(r.errors).toEqual([]);
  });

  it("rejects impossible margin targets", () => {
    const r = calculatePricing({ landedCostCents: 100, retailPriceCents: null, targetMarginPct: 98, variableSellingPct: 5, fixedSellingCents: 0 });
    expect(r.suggestedPriceCents).toBeNull();
    expect(r.errors.length).toBeGreaterThan(0);
  });
});

// ── Capital recovery ───────────────────────────────────────────────────────

describe("capital recovery", () => {
  const purchase = "2026-01-01";
  const day = (n: number) => daysBetween("2026-01-01", "2026-01-01") === 0 && new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);

  it("no sales", () => {
    const r = computeRecovery({ investmentCents: 100000, purchaseDate: purchase, availableDate: null, events: [], today: TODAY });
    expect(r.status).toBe("no_sales");
    expect(r.recoveryPct).toBe(0);
    expect(r.remainingCents).toBe(100000);
  });

  it("spec example: $1,000 batch, three sales, then a $200 refund", () => {
    const events = [
      { date: day(10) as string, amountCents: 40000, kind: "sale" as const },
      { date: day(20) as string, amountCents: 35000, kind: "sale" as const },
      { date: day(35) as string, amountCents: 30000, kind: "sale" as const },
    ];
    const r = computeRecovery({ investmentCents: 100000, purchaseDate: purchase, availableDate: null, events, today: TODAY });
    expect(r.cumulativeCents).toBe(105000);
    expect(r.recoveryPct).toBeCloseTo(105, 10);
    expect(r.remainingCents).toBe(0);
    expect(r.surplusCents).toBe(5000);
    expect(r.firstBreakEvenDate).toBe(day(35));
    expect(r.daysPurchaseToBreakEven).toBe(35);
    expect(r.status).toBe("recovered");

    const after = computeRecovery({
      investmentCents: 100000, purchaseDate: purchase, availableDate: null, today: TODAY,
      events: [...events, { date: day(50) as string, amountCents: -20000, kind: "refund" }],
    });
    expect(after.cumulativeCents).toBe(85000);
    expect(after.recoveryPct).toBeCloseTo(85, 10);
    expect(after.remainingCents).toBe(15000);
    expect(after.firstBreakEvenDate).toBe(day(35)); // preserved
    expect(after.recovered).toBe(false);
    expect(after.status).toBe("reversed");
    expect(after.reversedDate).toBe(day(50));
  });

  it("exactly at break-even counts as recovered", () => {
    const r = computeRecovery({ investmentCents: 50000, purchaseDate: purchase, availableDate: null, today: TODAY, events: [{ date: "2026-02-01", amountCents: 50000, kind: "sale" }] });
    expect(r.recovered).toBe(true);
    expect(r.surplusCents).toBe(0);
  });

  it("partial refund after break-even, then recovers again", () => {
    const r = computeRecovery({
      investmentCents: 1000, purchaseDate: purchase, availableDate: "2026-01-20", today: TODAY,
      events: [
        { date: "2026-02-01", amountCents: 1100, kind: "sale" },
        { date: "2026-02-05", amountCents: -300, kind: "refund" },
        { date: "2026-03-01", amountCents: 400, kind: "sale" },
      ],
    });
    expect(r.firstBreakEvenDate).toBe("2026-02-01");
    expect(r.latestRecoveryDate).toBe("2026-03-01");
    expect(r.status).toBe("recovered");
    expect(r.daysAvailableToBreakEven).toBe(12);
    expect(r.timeline.filter((p) => p.fellBelow)).toHaveLength(1);
  });

  it("break-even date comes from event order, not today's totals", () => {
    const r = computeRecovery({
      investmentCents: 1000, purchaseDate: purchase, availableDate: null, today: TODAY,
      // supplied out of order
      events: [
        { date: "2026-04-01T10:00:00Z", amountCents: 600, kind: "sale" },
        { date: "2026-03-01T10:00:00Z", amountCents: 500, kind: "sale" },
      ],
    });
    expect(r.firstBreakEvenDate).toBe("2026-04-01");
  });

  it("units sold at break-even", () => {
    const r = computeRecovery({
      investmentCents: 1000, purchaseDate: purchase, availableDate: null, today: TODAY,
      events: [{ date: "2026-02-01", amountCents: 600, kind: "sale" }, { date: "2026-02-10", amountCents: 600, kind: "sale" }],
      unitFirstSaleDates: ["2026-02-01", "2026-02-10", null, "2026-05-01"],
    });
    expect(r.unitsSoldAtBreakEven).toBe(2);
    expect(r.pctSoldAtBreakEven).toBe(50);
  });

  it("undated proceeds count today but flag the timeline incomplete", () => {
    const r = computeRecovery({ investmentCents: 1000, purchaseDate: purchase, availableDate: null, today: TODAY, events: [{ date: null, amountCents: 1200, kind: "sale" }] });
    expect(r.recovered).toBe(true);
    expect(r.firstBreakEvenDate).toBeNull();
    expect(r.incomplete).toBe(true);
  });

  it("a corrected (higher) acquisition cost changes recovery without inventing dates", () => {
    const events = [{ date: "2026-02-01", amountCents: 1000, kind: "sale" as const }];
    expect(computeRecovery({ investmentCents: 900, purchaseDate: purchase, availableDate: null, events, today: TODAY }).recovered).toBe(true);
    const corrected = computeRecovery({ investmentCents: 1500, purchaseDate: purchase, availableDate: null, events, today: TODAY });
    expect(corrected.recovered).toBe(false);
    expect(corrected.firstBreakEvenDate).toBeNull();
  });
});

// ── Attribution ────────────────────────────────────────────────────────────

describe("order-line attribution", () => {
  const lines = [
    { order_id: "o1", product_id: "p1", line_total: 300, price_usd: 300, quantity: 1 },
    { order_id: "o1", product_id: "p2", line_total: 100, price_usd: 100, quantity: 1 },
    { order_id: "o1", product_id: null, line_total: 100, price_usd: 100, quantity: 1 }, // add-on, not an investment
  ];

  it("excludes sales tax / shipping and nets the processing fee against the customer-paid fee", () => {
    const p = rowProceeds(row({ eventId: "s", orderId: "o1", type: "sale", productRevenue: 50000, shipping: 2000, salesTax: 4500, netCustomerFee: 1500, netProcessingFee: 1600 }));
    expect(p?.merchandise).toBe(50000);
    expect(p?.feeAdj).toBe(-100);
  });

  it("splits a multi-investment order by line share — never the whole order to each", () => {
    const rows = [row({ eventId: "s", orderId: "o1", type: "sale", productRevenue: 45000, netCustomerFee: 0, netProcessingFee: 1000 })];
    const a = attributeToProducts(rows, lines, new Set(["p1", "p2"]));
    expect(a.get("p1")?.realizedMerchandiseCents).toBe(27000);
    expect(a.get("p2")?.realizedMerchandiseCents).toBe(9000);
    // the add-on keeps its 9000 share; nothing double counted
    expect((a.get("p1")?.realizedMerchandiseCents ?? 0) + (a.get("p2")?.realizedMerchandiseCents ?? 0)).toBe(36000);
    expect(a.get("p1")?.feeAdjustmentCents).toBe(-600);
  });

  it("partial and full refunds reduce proceeds; unknown refund splits are conservative and flagged", () => {
    const rows = [
      row({ eventId: "s", orderId: "o2", type: "sale", productRevenue: 10000 }),
      row({ eventId: "r", orderId: "o2", type: "refund", transactionDate: "2026-03-01T00:00:00Z", productRevenue: null, otherRevenue: -4000, totalRefund: -4000 }),
    ];
    const a = attributeToProducts(rows, [{ order_id: "o2", product_id: "p9", line_total: 100, price_usd: 100, quantity: 1 }], new Set(["p9"]));
    expect(a.get("p9")?.realizedMerchandiseCents).toBe(6000);
    expect(a.get("p9")?.grossMerchandiseCents).toBe(10000);
    expect(a.get("p9")?.incomplete).toBe(true);
  });

  it("ignores rows with no order (account fees, unlinked payments)", () => {
    expect(rowProceeds(row({ eventId: "f", orderId: "", type: "account_fee" }))).toBeNull();
  });
});

// ── Investments, lifecycle, portfolio ──────────────────────────────────────

describe("investment metrics", () => {
  const sale = (pid: string, cents: number, date: string) => ({
    productId: pid, grossMerchandiseCents: cents, realizedMerchandiseCents: cents, feeAdjustmentCents: 0, netProceedsCents: cents,
    firstSaleDate: date, lastSaleDate: date, saleCount: 1, incomplete: false,
    events: [{ date, kind: "sale" as const, label: "Sale", orderId: "o", orderNumber: "BBJ-1", merchandiseCents: cents, feeAdjustmentCents: 0, proceedsCents: cents, estimated: false }],
  });

  it("supplier batch: realized COGS only on sold units; unallocated cost stays visible", () => {
    const b = batch({ id: "b", total_batch_cost_usd: 1000, item_count: 3, partner_payment_usd: 200 });
    const items = [
      item({ id: "i1", batch_id: "b", product_id: "p1", assigned_inventory_cost_usd: 400 }),
      item({ id: "i2", batch_id: "b", product_id: "p2", assigned_inventory_cost_usd: 400 }),
    ];
    const products = [product({ id: "p1", status: "sold", price_display_usd: 900 }), product({ id: "p2", price_display_usd: 800 })];
    const computed = computeItems({ items, batches: [b], products, expenses: [], attribution: new Map([["p1", sale("p1", 90000, "2026-02-01T00:00:00Z")]]), pricing: NO_SELLING, today: TODAY });
    const [inv] = computeInvestments([b], computed, NO_SELLING, TODAY);
    expect(inv.investmentCents).toBe(100000);
    expect(inv.realizedCogsCents).toBe(40000);
    expect(inv.realizedGrossProfitCents).toBe(50000);
    expect(inv.remainingCostCents).toBe(40000);
    expect(inv.unallocatedCents).toBe(20000);
    expect(inv.missingItems).toBe(1);
    expect(inv.recovery.recoveryPct).toBeCloseTo(90, 10);
    expect(inv.projectedRetailCents).toBe(80000);
    // partner money is tracked, never treated as sales proceeds
    expect(inv.partnerPaymentInCents).toBe(20000);
    expect(inv.netProceedsCents).toBe(90000);
    expect(reconcileCosts(inv, computed).differenceCents).toBe(0);
  });

  it("linking a product after its historical sale picks up the sale", () => {
    const computed = computeItems({
      items: [item({ id: "late", product_id: "p5", purchase_currency: "USD", purchase_price_original: 100, exchange_rate: 1 })],
      batches: [], products: [product({ id: "p5", status: "sold" })], expenses: [],
      attribution: new Map([["p5", sale("p5", 30000, "2025-12-01T00:00:00Z")]]), pricing: NO_SELLING, today: TODAY,
    });
    expect(computed[0].realizedMerchandiseCents).toBe(30000);
    expect(computed[0].status).toBe("sold");
  });

  it("write-offs move cost out of remaining inventory and into realized loss; supplier refunds recover capital", () => {
    const computed = computeItems({
      items: [item({ id: "w", purchase_currency: "USD", purchase_price_original: 200, exchange_rate: 1, disposition: "returned_to_supplier", disposition_date: "2026-03-01", disposition_recovery_usd: 150 })],
      batches: [], products: [], expenses: [], attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    const [inv] = computeInvestments([], computed, NO_SELLING, TODAY);
    expect(inv.remainingCostCents).toBe(0);
    expect(inv.writtenOffCents).toBe(20000);
    expect(inv.realizedContributionCents).toBe(15000 - 20000);
    expect(inv.recovery.cumulativeCents).toBe(15000);
    expect(reconcileCosts(inv, computed).differenceCents).toBe(0);
  });

  it("product system stays authoritative for availability", () => {
    expect(deriveStatus(item({ id: "a", product_id: "p" }), product({ id: "p", status: "available" }), undefined)).toBe("listed");
    expect(deriveStatus(item({ id: "a", product_id: "p" }), product({ id: "p", status: "reserved" }), undefined)).toBe("reserved");
    expect(deriveStatus(item({ id: "a", product_id: "p" }), product({ id: "p", is_published: false }), undefined)).toBe("unlisted");
    expect(deriveStatus(item({ id: "a" }), undefined, undefined)).toBe("purchased");
    expect(deriveStatus(item({ id: "a", archived_at: "2026-01-01" }), product({ id: "p", status: "sold" }), undefined)).toBe("archived");
  });

  it("portfolio margin is revenue-weighted, not an average of percentages", () => {
    const items = [
      item({ id: "a", product_id: "pa", purchase_currency: "USD", purchase_price_original: 10, exchange_rate: 1 }),
      item({ id: "b", product_id: "pb", purchase_currency: "USD", purchase_price_original: 900, exchange_rate: 1 }),
    ];
    const products = [product({ id: "pa", status: "sold" }), product({ id: "pb", status: "sold" })];
    const computed = computeItems({
      items, batches: [], products, expenses: [], pricing: NO_SELLING, today: TODAY,
      attribution: new Map([["pa", sale("pa", 10000, "2026-02-01")], ["pb", sale("pb", 100000, "2026-02-01")]]),
    });
    const agg = aggregate(computeInvestments([], computed, NO_SELLING, TODAY));
    // (90 + 100) / (100 + 1000) = 17.27%, not mean(90%, 10%) = 50%
    expect(agg.realizedGrossMarginPct).toBeCloseTo((19000 / 110000) * 100, 8);
    expect(agg.recoveredCount).toBe(2);
  });

  it("trip break-even: inventory-only vs. full trip including travel; personal share excluded", () => {
    const computed = computeItems({
      items: [item({ id: "t1", product_id: "pt", sourcing_trip_id: "trip", purchase_currency: "USD", purchase_price_original: 1000, exchange_rate: 1 })],
      batches: [], products: [product({ id: "pt", status: "sold" })], expenses: [], pricing: NO_SELLING, today: TODAY,
      attribution: new Map([["pt", sale("pt", 120000, "2026-02-01")]]),
    });
    const inv = computeInvestments([], computed, NO_SELLING, TODAY);
    const [trip] = computeTrips(
      [{ id: "trip", name: "China", trip_code: null, start_date: "2026-01-01", end_date: "2026-01-10", countries: ["CN"], status: "completed", archived_at: null }],
      inv, computed,
      [{ id: "e", sourcing_trip_id: "trip", expense_date: "2026-01-02", amount_usd: 600, deductible_amount_usd: 300, trip_expense_type: "accommodation" }],
      TODAY
    );
    expect(trip.travelExpenseCents).toBe(30000);
    expect(trip.personalPortionCents).toBe(30000);
    expect(trip.inventoryRecovery.recovered).toBe(true);
    expect(trip.fullTripRecovery.recovered).toBe(false);
    expect(trip.totalTripInvestmentCents).toBe(130000);
  });

  it("aging buckets and stagnant detection", () => {
    expect(agingBucket(0)).toBe("0-30");
    expect(agingBucket(31)).toBe("31-60");
    expect(agingBucket(400)).toBe("365+");
    expect(median([5, 1, 3, 2])).toBe(2.5);
    const computed = computeItems({
      items: [
        item({ id: "old", product_id: "po", purchase_date: "2025-01-01", purchase_currency: "USD", purchase_price_original: 500, exchange_rate: 1 }),
        item({ id: "new", purchase_date: "2026-05-20", purchase_currency: "USD", purchase_price_original: 50, exchange_rate: 1 }),
      ],
      batches: [], products: [product({ id: "po", published_at: "2025-02-01T00:00:00Z" })], expenses: [],
      attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    const a = agingReport(computed);
    expect(a.unsoldCostCents).toBe(55000);
    expect(a.stagnantItemIds).toEqual(["old"]);
    expect(a.byPurchaseAge.find((b) => b.key === "365+")?.costCents).toBe(50000);
    expect(a.unlistedCount).toBe(1);
  });
});

// ── Bulk import parsing & CSV safety ───────────────────────────────────────

import { parseImport, parseGrid } from "@/lib/inventory-investments/parse";
import { itemsCsv } from "@/lib/inventory-investments/csv";

describe("bulk import parsing", () => {
  it("parses tab-separated paste with aliases in any column order", () => {
    const p = parseImport("Price\tName\tCurrency\tCert\n1,200\tLavender bangle\tcny\tNGTC-1\n800\tPendant\tVND\t");
    expect(p.missingRequired).toEqual([]);
    expect(p.rows).toEqual([
      { purchase_price_original: "1,200", item_name: "Lavender bangle", purchase_currency: "CNY", certificate_id: "NGTC-1" },
      { purchase_price_original: "800", item_name: "Pendant", purchase_currency: "VND" },
    ]);
  });

  it("handles quoted CSV fields with commas, quotes and newlines", () => {
    const g = parseGrid('item_name,notes\n"Bangle, 56mm","said ""icy""\nline two"\n');
    expect(g).toEqual([["item_name", "notes"], ["Bangle, 56mm", 'said "icy"\nline two']]);
  });

  it("reports missing required and unknown columns", () => {
    const p = parseImport("foo,item_name\nx,y");
    expect(p.missingRequired).toEqual(["purchase_price_original"]);
    expect(p.unknownColumns).toEqual(["foo"]);
  });
});

describe("CSV export safety", () => {
  it("escapes formula-looking text so spreadsheets don't execute it", () => {
    const computed = computeItems({
      items: [item({ id: "x", item_name: "=HYPERLINK(\"http://evil\")", purchase_currency: "USD", purchase_price_original: 10, exchange_rate: 1 })],
      batches: [], products: [], expenses: [], attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    const csv = itemsCsv(computed);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).not.toMatch(/,=HYPERLINK/);
  });
});

describe("COGS completeness", () => {
  it("flags a supplier batch whose sold units carry no allocated cost", () => {
    const b = batch({ id: "b", total_batch_cost_usd: 1000, item_count: 2 });
    const computed = computeItems({
      items: [item({ id: "i1", batch_id: "b", product_id: "p1", assigned_inventory_cost_usd: 0 })],
      batches: [b], products: [product({ id: "p1", status: "sold" })], expenses: [], pricing: NO_SELLING, today: TODAY,
      attribution: new Map([["p1", { productId: "p1", grossMerchandiseCents: 50000, realizedMerchandiseCents: 50000, feeAdjustmentCents: 0, netProceedsCents: 50000, firstSaleDate: "2026-02-01", lastSaleDate: "2026-02-01", saleCount: 1, incomplete: false, events: [] }]]),
    });
    const inv = computeInvestments([b], computed, NO_SELLING, TODAY);
    expect(inv[0].cogsUnderstated).toBe(true);
    expect(aggregate(inv).cogsUnderstatedCount).toBe(1);
  });
});

// ── Received-based break-even & listing lifecycle ──────────────────────────

import { breakEvenDuration, breakEvenStats, durationStats } from "@/lib/inventory-investments/recovery";
import { firstListing } from "@/lib/inventory-investments/metrics";

describe("break-even bases", () => {
  const events = [{ date: "2026-03-01", amountCents: 1000, kind: "sale" as const }];

  it("only the start of the clock changes — the break-even date is identical", () => {
    const r = computeRecovery({ investmentCents: 1000, purchaseDate: "2026-01-01", receivedDate: "2026-02-01", availableDate: "2026-02-10", events, today: TODAY });
    expect(r.firstBreakEvenDate).toBe("2026-03-01");
    expect(r.daysPurchaseToBreakEven).toBe(59);
    expect(r.daysReceivedToBreakEven).toBe(28);
    expect(r.daysAvailableToBreakEven).toBe(19);
    expect(breakEvenDuration(r, "received")).toEqual({ kind: "days", days: 28 });
  });

  it("missing received date is reported as missing — never replaced by the purchase date", () => {
    const r = computeRecovery({ investmentCents: 1000, purchaseDate: "2026-01-01", receivedDate: null, availableDate: null, events, today: TODAY });
    expect(r.daysReceivedToBreakEven).toBeNull();
    expect(breakEvenDuration(r, "received")).toEqual({ kind: "missing_date" });
    expect(breakEvenDuration(r, "purchase")).toEqual({ kind: "days", days: 59 });
  });

  it("presale: capital recovered before receipt is flagged, not a negative duration", () => {
    const r = computeRecovery({ investmentCents: 1000, purchaseDate: "2026-01-01", receivedDate: "2026-04-01", availableDate: null, events, today: TODAY });
    expect(r.recoveredBeforeReceipt).toBe(true);
    expect(breakEvenDuration(r, "received")).toEqual({ kind: "before_start" });
  });

  it("unrecovered investments show elapsed time since receipt, never 0 days", () => {
    const r = computeRecovery({ investmentCents: 5000, purchaseDate: "2026-01-01", receivedDate: "2026-05-02", availableDate: null, events, today: TODAY });
    expect(breakEvenDuration(r, "received")).toEqual({ kind: "not_recovered", elapsedDays: 30 });
  });

  it("stats count only valid durations and report missing / pre-start / pending separately", () => {
    const mk = (received: string | null, amount: number) =>
      computeRecovery({ investmentCents: 1000, purchaseDate: "2026-01-01", receivedDate: received, availableDate: null, events: [{ date: "2026-03-01", amountCents: amount, kind: "sale" }], today: TODAY });
    const st = breakEvenStats([mk("2026-02-01", 1000), mk("2026-02-21", 1000), mk(null, 1000), mk("2026-04-01", 1000), mk("2026-02-01", 10)], "received");
    expect(st).toEqual({ avg: 18, median: 18, n: 2, missing: 1, beforeStart: 1, pending: 1 });
    expect(durationStats([]).median).toBeNull();
  });
});

describe("listing dates", () => {
  it("published_at is the first listing date and survives renewal", () => {
    expect(firstListing(product({ id: "p", created_at: "2026-01-01T20:00:00Z", published_at: "2026-02-15T10:00:00Z" })))
      .toEqual({ date: "2026-02-15", estimated: false });
  });
  it("a draft's creation date is not a listing date", () => {
    expect(firstListing(product({ id: "p", is_published: false, published_at: null }))).toEqual({ date: null, estimated: false });
  });
  it("backfilled (published_at = created_at) and missing publish times are flagged as estimates", () => {
    expect(firstListing(product({ id: "p", created_at: "2026-01-05T20:00:00Z", published_at: "2026-01-05T20:00:00Z" })).estimated).toBe(true);
    expect(firstListing(product({ id: "p", created_at: "2026-01-05T20:00:00Z", published_at: null, is_published: true })))
      .toEqual({ date: "2026-01-05", estimated: true });
  });
});

describe("listing completion & lifecycle", () => {
  const saleAttr = (pid: string, first: string, last = first) => ({
    productId: pid, grossMerchandiseCents: 10000, realizedMerchandiseCents: 10000, feeAdjustmentCents: 0, netProceedsCents: 10000,
    firstSaleDate: first, lastSaleDate: last, saleCount: first === last ? 1 : 2, incomplete: false,
    events: [{ date: first, kind: "sale" as const, label: "Sale", orderId: "o", orderNumber: null, merchandiseCents: 10000, feeAdjustmentCents: 0, proceedsCents: 10000, estimated: false }],
  });

  // Batch of 4: received Feb 1, listed over weeks (staggered), one never listed, one sold via DM with no listing.
  const b = batch({ id: "b", total_batch_cost_usd: 400, item_count: 4, purchase_date: "2026-01-01", received_date: "2026-02-01" });
  const items4 = [
    item({ id: "u1", batch_id: "b", product_id: "p1", assigned_inventory_cost_usd: 100 }),
    item({ id: "u2", batch_id: "b", product_id: "p2", assigned_inventory_cost_usd: 100 }),
    item({ id: "u3", batch_id: "b", product_id: "p3", assigned_inventory_cost_usd: 100 }),
    item({ id: "u4", batch_id: "b", product_id: "p4", assigned_inventory_cost_usd: 100 }),
  ];
  const products4 = [
    product({ id: "p1", status: "sold", published_at: "2026-02-05T20:00:00Z" }),
    product({ id: "p2", status: "available", published_at: "2026-03-20T20:00:00Z" }),
    product({ id: "p3", status: "available", is_published: false, published_at: null }),
    product({ id: "p4", status: "sold", is_published: false, published_at: null }),
  ];
  const computed = computeItems({
    items: items4, batches: [b], products: products4, expenses: [], pricing: NO_SELLING, today: TODAY,
    // p1 sold, was returned, then resold — counted once, at the resale.
    attribution: new Map([["p1", saleAttr("p1", "2026-02-10", "2026-03-01")], ["p4", saleAttr("p4", "2026-02-20")]]),
  });
  const [inv] = computeInvestments([b], computed, NO_SELLING, TODAY);

  it("separates listing completion from sell-through", () => {
    expect(inv.itemsHistoricallyListed).toBe(2);
    expect(inv.listingCompletionPct).toBe(50);
    expect(inv.itemsSold).toBe(2);
    expect(inv.sellThroughPct).toBe(50);
    // sold-without-listing (p4) is excluded from listed sell-through and reported on its own
    expect(inv.itemsSoldWithoutListing).toBe(1);
    expect(inv.listedSellThroughPct).toBe(50);
    expect(inv.unlistedCostCents).toBe(10000);
    expect(inv.listedUnsoldCostCents).toBe(10000);
  });

  it("reconstructs staggered listing milestones; pending ones stay null", () => {
    expect(inv.receivedDate).toBe("2026-02-01");
    expect(inv.receivedDateSource).toBe("batch");
    expect(inv.milestones.firstListed).toBe("2026-02-05");
    expect(inv.milestones.listed50).toBe("2026-03-20");
    expect(inv.milestones.listed100).toBeNull();
    expect(inv.milestones.soldOut).toBeNull();
  });

  it("returned-then-resold unit uses its standing sale and is counted once", () => {
    const u1 = computed.find((i) => i.id === "u1")!;
    expect(u1.saleDate).toBe("2026-03-01");
    expect(u1.daysListedToSold).toBe(24);
    expect(u1.daysReceivedToListed).toBe(4);
    expect(inv.unitDurations.listedToSold).toEqual([24, "pending"]);
    expect(inv.unitDurations.receivedToListed).toEqual([4, 47, "pending", "pending"]);
  });

  it("batch without its own received date falls back to the earliest unit date, labelled as such", () => {
    const b2 = batch({ id: "b2", received_date: null, total_batch_cost_usd: 100, item_count: 2 });
    const c2 = computeItems({
      items: [item({ id: "a", batch_id: "b2", received_date: "2026-03-10" }), item({ id: "c", batch_id: "b2", received_date: "2026-03-02" })],
      batches: [b2], products: [], expenses: [], attribution: new Map(), pricing: NO_SELLING, today: TODAY,
    });
    const [i2] = computeInvestments([b2], c2, NO_SELLING, TODAY);
    expect(i2.receivedDate).toBe("2026-03-02");
    expect(i2.receivedDateSource).toBe("items");
    const solo = computeInvestments([], computeItems({ items: [item({ id: "s" })], batches: [], products: [], expenses: [], attribution: new Map(), pricing: NO_SELLING, today: TODAY }), NO_SELLING, TODAY);
    expect(solo[0].receivedDate).toBeNull();
  });

  it("aggregates listing prep and selling time with sample sizes", () => {
    const agg = aggregate([inv]);
    expect(agg.receivedToListed).toMatchObject({ n: 2, pending: 2, median: 25.5 });
    expect(agg.listedToSold).toMatchObject({ n: 1, pending: 1 });
    expect(agg.listingCompletionPct).toBe(50);
    expect(agg.missingReceivedCount).toBe(0);
  });
});

describe("investments CSV basis", () => {
  it("headline column follows the selected basis; missing dates export as N/A, never 0", async () => {
    const { investmentsCsv } = await import("@/lib/inventory-investments/csv");
    const b = batch({ id: "b", total_batch_cost_usd: 100, item_count: 1, received_date: null });
    const computed = computeItems({
      items: [item({ id: "u", batch_id: "b", product_id: "p", assigned_inventory_cost_usd: 100 })],
      batches: [b], products: [product({ id: "p", status: "sold", published_at: "2026-01-20T20:00:00Z" })], expenses: [], pricing: NO_SELLING, today: TODAY,
      attribution: new Map([["p", { productId: "p", grossMerchandiseCents: 20000, realizedMerchandiseCents: 20000, feeAdjustmentCents: 0, netProceedsCents: 20000, firstSaleDate: "2026-02-01T20:00:00Z", lastSaleDate: "2026-02-01T20:00:00Z", saleCount: 1, incomplete: false, events: [{ date: "2026-02-01T20:00:00Z", kind: "sale" as const, label: "Sale", orderId: "o", orderNumber: null, merchandiseCents: 20000, feeAdjustmentCents: 0, proceedsCents: 20000, estimated: false }] }]]),
    });
    const inv = computeInvestments([b], computed, NO_SELLING, TODAY);
    const received = investmentsCsv(inv, "received").split("\r\n");
    expect(received[0]).toContain("Headline Days to Break-Even (Received → Break-Even)");
    expect(received[1].split(",")[0]).toBe("N/A (date missing)");
    const purchase = investmentsCsv(inv, "purchase").split("\r\n");
    expect(purchase[1].split(",")[0]).toBe("31");
  });
});

// ── Unlinked inventory, pending allocation, selling-expense defaults ───────

describe("unlinked physical inventory (Dreamy Pastel scenario)", () => {
  const b = batch({ id: "dp", total_batch_cost_usd: 1217.92, item_count: 11, received_date: "2026-12-03" });
  const rows = Array.from({ length: 11 }, (_, k) => item({
    id: `dp${k}`, batch_id: "dp", certificate_id: String(9435 + k), assigned_inventory_cost_usd: 0, item_expense_usd: 20,
  }));
  const run = (items: RawInvItem[], products: RawProduct[] = []) => {
    const computed = computeItems({ items, batches: [b], products, expenses: [], attribution: new Map(), pricing: NO_SELLING, today: TODAY });
    return { computed, inv: computeInvestments([b], computed, NO_SELLING, TODAY)[0] };
  };

  it("counts 11 owned items with none linked, published or sold", () => {
    const { inv } = run(rows);
    expect(inv.itemsPurchased).toBe(11);
    expect(inv.itemsLinked).toBe(0);
    expect(inv.itemsUnlinked).toBe(11);
    expect(inv.itemsHistoricallyListed).toBe(0);
    expect(inv.itemsSold).toBe(0);
    expect(inv.linkingCompletionPct).toBe(0);
    expect(inv.listingCompletionPct).toBe(0);
    expect(inv.sellThroughPct).toBe(0);
  });

  it("treats $0 assigned cost as pending allocation, not free: capital held = full batch cost", () => {
    const { inv, computed } = run(rows);
    expect(inv.investmentCents).toBe(121792);
    expect(inv.unallocatedCents).toBe(121792);
    expect(inv.remainingCostCents).toBe(0); // allocated cost held — none yet
    expect(inv.heldCapitalCents).toBe(121792); // allocated + unallocated, no double count
    expect(inv.avgAcquisitionCostCents).toBe(11072);
    expect(inv.itemsCostPending).toBe(11);
    expect(computed.every((i) => i.costPending)).toBe(true);
    expect(computed.reduce((s, i) => s + i.capitalCents, 0)).toBe(121792);
    expect(agingReport(computed).unsoldCostCents).toBe(121792);
    expect(reconcileCosts(inv, computed).differenceCents).toBe(0);
  });

  it("pending selling expense is $220, projected only — not capitalized, not realized", () => {
    const { inv, computed } = run(rows);
    expect(inv.pendingSellingExpenseCents).toBe(22000);
    expect(computed.every((i) => i.landedCents === 0)).toBe(true);
    expect(inv.realizedContributionCents).toBe(0);
    expect(inv.investmentCents).toBe(121792);
  });

  it("linking one item: linked 1, unlinked 10, purchased still 11; a draft product isn't published", () => {
    const linked = rows.map((r, k) => (k === 0 ? { ...r, product_id: "draft1" } : r));
    const { inv } = run(linked, [product({ id: "draft1", is_published: false, published_at: null })]);
    expect(inv.itemsPurchased).toBe(11);
    expect(inv.itemsLinked).toBe(1);
    expect(inv.itemsUnlinked).toBe(10);
    expect(inv.itemsHistoricallyListed).toBe(0);
  });

  it("units not yet recorded keep their share of unallocated capital", () => {
    const { inv, computed } = run(rows.slice(0, 5));
    expect(inv.missingItems).toBe(6);
    expect(inv.heldCapitalCents).toBe(121792);
    // 5 recorded units take 5 of 11 equal shares; the other 6 shares stay with the unrecorded units.
    const shares = allocateCents(121792, Array.from({ length: 11 }, () => 1));
    expect(computed.reduce((s, i) => s + i.pendingCostShareCents, 0)).toBe(shares.slice(0, 5).reduce((s, x) => s + x, 0));
  });

  it("projected contribution uses each item's own selling expense ($0 respected)", () => {
    const priced = [
      item({ id: "a", batch_id: "x", product_id: "pa", assigned_inventory_cost_usd: 100, item_expense_usd: 20 }),
      item({ id: "c", batch_id: "x", product_id: "pc", assigned_inventory_cost_usd: 100, item_expense_usd: 0 }),
    ];
    const bx = batch({ id: "x", total_batch_cost_usd: 200, item_count: 2 });
    const computed = computeItems({ items: priced, batches: [bx], products: [product({ id: "pa", price_display_usd: 300 }), product({ id: "pc", price_display_usd: 300 })], expenses: [], attribution: new Map(), pricing: { variableSellingPct: 0, fixedSellingCents: 9999 }, today: TODAY });
    const [i] = computeInvestments([bx], computed, { variableSellingPct: 0, fixedSellingCents: 9999 }, TODAY);
    expect(i.projectedContributionCents).toBe(60000 - 20000 - 2000);
  });
});

// ── Hybrid acquisition-cost allocation (Calculate Allocated Cost) ──────────

import { planAllocation, allocationInputHash, type AllocationUnit, type AllocationSettings } from "@/lib/inventory-investments/allocation";

describe("hybrid allocation engine", () => {
  const unit = (id: string, p: Partial<AllocationUnit> = {}): AllocationUnit => ({
    id, label: id, certificateId: null, productName: null, method: "proportional", assignedCents: 0, locked: false, sold: false,
    manualReferenceCents: null, originalReferenceCents: null, listPriceCents: null, plannedRetailCents: null, currentPriceCents: null,
    sellingExpenseCents: 2000, ...p,
  });
  const settings = (p: Partial<AllocationSettings> = {}): AllocationSettings => ({ totalCents: 200000, purchasedUnits: 20, strategy: "average", defaultReferenceCents: null, recalculateSold: false, ...p });
  const reconciles = (plan: ReturnType<typeof planAllocation>) =>
    expect(plan.allocatedCents + plan.reservedUnrecordedCents + plan.reservedMissingCents).toBe(plan.totalCents);

  it("1. $2,000 / 20 Equal items → $100 each", () => {
    const plan = planAllocation(Array.from({ length: 20 }, (_, k) => unit(`e${k}`, { method: "equal" })), settings());
    expect(plan.items.every((i) => i.afterCents === 10000)).toBe(true);
    reconciles(plan);
  });

  it("2–3. Manual costs are respected; exceeding the batch cost is rejected", () => {
    const ok = planAllocation([unit("a", { method: "manual", assignedCents: 120000 }), unit("b", { method: "manual", assignedCents: 80000 })], settings({ purchasedUnits: 2 }));
    expect(ok.ok).toBe(true);
    expect(ok.items.map((i) => i.afterCents)).toEqual([120000, 80000]);
    expect(ok.unallocatedCents).toBe(0);
    const over = planAllocation([unit("a", { method: "manual", assignedCents: 150000 }), unit("b", { method: "manual", assignedCents: 80000 })], settings({ purchasedUnits: 2 }));
    expect(over.ok).toBe(false);
    expect(over.errors.join(" ")).toMatch(/more than the batch cost/);
    const missing = planAllocation([unit("a", { method: "manual", assignedCents: 0 })], settings({ purchasedUnits: 1 }));
    expect(missing.errors.join(" ")).toMatch(/no cost entered/);
  });

  it("4. fully proportional by reference price; sale price is never a weight", () => {
    const plan = planAllocation([
      unit("a", { listPriceCents: 300000, currentPriceCents: 150000 }), // on sale at half price
      unit("b", { listPriceCents: 100000 }),
    ], settings({ totalCents: 100000, purchasedUnits: 2 }));
    expect(plan.items.map((i) => i.afterCents)).toEqual([75000, 25000]);
    expect(plan.items[0].referenceSource).toBe("original_retail");
    expect(plan.items[0].persistOriginalCents).toBe(300000); // preserved on apply
  });

  it("5 & 10. 16 priced + 4 unpriced + nothing silently dumped on priced items", () => {
    const units = [
      ...Array.from({ length: 16 }, (_, k) => unit(`p${k}`, { listPriceCents: 50000 })),
      ...Array.from({ length: 4 }, (_, k) => unit(`u${k}`)),
    ];
    const plan = planAllocation(units, settings());
    expect(plan.items.every((i) => i.afterCents === 10000)).toBe(true); // unpriced estimated at the batch average
    expect(plan.estimatedReferenceCount).toBe(4);
    expect(plan.status).toBe("provisional");
    reconciles(plan);
  });

  it("6. no prices anywhere → equal fallback", () => {
    const plan = planAllocation(Array.from({ length: 4 }, (_, k) => unit(`u${k}`)), settings({ totalCents: 100000, purchasedUnits: 4 }));
    expect(plan.items.map((i) => i.afterCents)).toEqual([25000, 25000, 25000, 25000]);
    expect(plan.items[0].referenceSource).toBe("equal_fallback");
  });

  it("7. mixed manual + equal + proportional reconciles; equal items equal to each other at the neutral weight", () => {
    const plan = planAllocation([
      unit("m", { method: "manual", assignedCents: 40000 }),
      unit("e1", { method: "equal" }), unit("e2", { method: "equal" }),
      unit("p1", { listPriceCents: 30000 }), unit("p2", { listPriceCents: 10000 }),
    ], settings({ totalCents: 120000, purchasedUnits: 5 }));
    const by = Object.fromEntries(plan.items.map((i) => [i.id, i.afterCents]));
    expect(by.m).toBe(40000);
    // pool 80,000; weights p1 300, p2 100, equal items neutral 200 each → 800 total
    expect(by).toMatchObject({ p1: 30000, p2: 10000, e1: 20000, e2: 20000 });
    expect(plan.manualCents).toBe(40000);
    reconciles(plan);
  });

  it("8. locked items never change", () => {
    const plan = planAllocation([unit("l", { locked: true, assignedCents: 12345, listPriceCents: 99999 }), unit("p", { listPriceCents: 10000 })], settings({ totalCents: 50000, purchasedUnits: 2 }));
    expect(plan.items[0].afterCents).toBe(12345);
    expect(plan.items[1].afterCents).toBe(50000 - 12345);
  });

  it("10. unrecorded purchased units keep their share reserved at batch level", () => {
    const units = Array.from({ length: 13 }, (_, k) => unit(`r${k}`, { listPriceCents: 40000 }));
    const plan = planAllocation(units, settings({ totalCents: 200000, purchasedUnits: 20 }));
    expect(plan.unrecordedUnits).toBe(7);
    expect(plan.reservedUnrecordedCents).toBe(70000);
    expect(plan.items.every((i) => i.afterCents === 10000)).toBe(true);
    reconciles(plan);
  });

  it("11–12. a newly linked price changes the input hash (recalc recommended) — a markdown does not", () => {
    const base = [unit("a", { listPriceCents: 10000 }), unit("b")];
    const h = allocationInputHash(base, settings());
    expect(allocationInputHash([base[0], { ...base[1], listPriceCents: 20000 }], settings())).not.toBe(h);
    expect(allocationInputHash([{ ...base[0], currentPriceCents: 5000 }, base[1]], settings())).toBe(h);
    // Preserved original wins over a later list-price edit.
    const kept = planAllocation([unit("a", { originalReferenceCents: 10000, listPriceCents: 8000 }), unit("b", { listPriceCents: 10000 })], settings({ totalCents: 20000, purchasedUnits: 2 }));
    expect(kept.items.map((i) => i.afterCents)).toEqual([10000, 10000]);
  });

  it("sold items with a cost are preserved unless an explicit recalculation is requested", () => {
    const units = [unit("s", { sold: true, assignedCents: 30000, listPriceCents: 10000 }), unit("p", { listPriceCents: 10000 })];
    const keep = planAllocation(units, settings({ totalCents: 100000, purchasedUnits: 2 }));
    expect(keep.items[0].afterCents).toBe(30000);
    expect(keep.soldImpact.items).toBe(0);
    const recalc = planAllocation(units, settings({ totalCents: 100000, purchasedUnits: 2, recalculateSold: true }));
    expect(recalc.items[0].afterCents).toBe(50000);
    expect(recalc.soldImpact).toMatchObject({ items: 1, deltaCents: 20000 });
    // A sold item with no cost yet is part of the first allocation (shown as a sold impact).
    const first = planAllocation([unit("s", { sold: true, listPriceCents: 10000 }), unit("p", { listPriceCents: 10000 })], settings({ totalCents: 100000, purchasedUnits: 2 }));
    expect(first.soldImpact.items).toBe(1);
  });

  it("missing-price strategies: median, default price, leave unallocated", () => {
    const units = [unit("a", { listPriceCents: 10000 }), unit("b", { listPriceCents: 20000 }), unit("c", { listPriceCents: 90000 }), unit("x")];
    const med = planAllocation(units, settings({ totalCents: 140000, purchasedUnits: 4, strategy: "median" }));
    expect(med.items[3]).toMatchObject({ referenceSource: "batch_median", afterCents: 20000 });
    const def = planAllocation(units, settings({ totalCents: 140000, purchasedUnits: 4, strategy: "default_price", defaultReferenceCents: 20000 }));
    expect(def.items[3].referenceSource).toBe("batch_default");
    expect(planAllocation(units, settings({ strategy: "default_price", purchasedUnits: 4 })).ok).toBe(false);
    const leave = planAllocation(units, settings({ totalCents: 160000, purchasedUnits: 4, strategy: "leave_unallocated" }));
    expect(leave.items[3].afterCents).toBe(0);
    expect(leave.reservedMissingCents).toBe(40000); // average-sized share held back, not given to a, b, c
    expect(leave.items.slice(0, 3).map((i) => i.afterCents)).toEqual([10000, 20000, 90000]);
    reconciles(leave);
  });

  it("15. rounding reconciles to the cent", () => {
    const plan = planAllocation(Array.from({ length: 3 }, (_, k) => unit(`e${k}`, { method: "equal" })), settings({ totalCents: 100000, purchasedUnits: 3 }));
    expect(plan.items.map((i) => i.afterCents)).toEqual([33334, 33333, 33333]);
    expect(plan.roundingCents).toBe(1);
  });

  it("16. the $20 selling expense stays out of acquisition cost", () => {
    const plan = planAllocation([unit("a", { method: "equal", sellingExpenseCents: 2000 })], settings({ totalCents: 10000, purchasedUnits: 1 }));
    expect(plan.items[0].afterCents).toBe(10000);
    expect(plan.items[0].sellingExpenseCents).toBe(2000);
  });
});

describe("data-quality fixes", () => {
  it("every issue type says how to fix it (or is an explicit no-action note)", async () => {
    const { ISSUE_FIXES } = await import("@/lib/inventory-investments/data-quality");
    for (const [id, f] of Object.entries(ISSUE_FIXES)) {
      expect(f.fix.length, id).toBeGreaterThan(20);
    }
    expect(ISSUE_FIXES.estimated_listing_date.informational).toBe(true);
    expect(ISSUE_FIXES.unallocated_supplier_cost.anchor).toBe("#allocation");
  });
});
