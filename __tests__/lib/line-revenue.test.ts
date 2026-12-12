import { describe, expect, it } from "vitest";
import {
  adjustedMerchandiseCents,
  buildLinePricingSnapshots,
  computeBufferPerformance,
  splitMerchandise,
  type BufferOrderLine,
  type BufferRow,
} from "@/lib/pricing/line-revenue";

const snap = (retail: number, base: number) => ({ pricing_retail_price_usd: retail, pricing_base_price_usd: base, pricing_basis: "embedded_buffer" });

describe("actual vs adjusted merchandise revenue", () => {
  it("full-price sale: $1,115 → $1,000 adjusted, $115 buffer", () => {
    expect(splitMerchandise(111500, snap(1115, 1000))).toEqual({ actualCents: 111500, adjustedCents: 100000, bufferCents: 11500, hasEmbeddedBuffer: true });
  });
  it("10% discount is split proportionally: $1,003.50 → $900 adjusted, $103.50 buffer", () => {
    expect(splitMerchandise(100350, snap(1115, 1000))).toMatchObject({ adjustedCents: 90000, bufferCents: 10350 });
  });
  it("sale price uses the sale base: $890 → $800", () => {
    expect(adjustedMerchandiseCents(89000, snap(890, 800))).toBe(80000);
  });
  it("refunds reduce both, with the same ratio", () => {
    expect(splitMerchandise(-111500, snap(1115, 1000))).toMatchObject({ adjustedCents: -100000, bufferCents: -11500 });
  });
  it("legacy lines (no snapshot / no buffer) keep adjusted = actual", () => {
    expect(adjustedMerchandiseCents(50000, null)).toBe(50000);
    expect(adjustedMerchandiseCents(50000, { pricing_retail_price_usd: 500, pricing_base_price_usd: 500, pricing_basis: "no_buffer" })).toBe(50000);
    expect(adjustedMerchandiseCents(50000, { pricing_basis: "unknown" })).toBe(50000);
  });
  it("batch example: $2,510 actual, $2,250 adjusted, $260 buffers", () => {
    const lines = [[56000, snap(560, 500)], [83500, snap(835, 750)], [111500, snap(1115, 1000)]] as const;
    const t = lines.reduce((a, [c, s]) => { const x = splitMerchandise(c, s); return { a: a.a + x.actualCents, d: a.d + x.adjustedCents, b: a.b + x.bufferCents }; }, { a: 0, d: 0, b: 0 });
    expect(t).toEqual({ a: 251000, d: 225000, b: 26000 });
    expect(t.d / 150000).toBe(1.5); // adjusted investment recovery 150% on a $1,500 batch
  });
});

describe("buildLinePricingSnapshots", () => {
  const products = [
    { id: "p1", price_display_usd: 1115, base_price_usd: 1000, sale_price_usd: null, pricing_model_version: "legacy_buffered_v3", pricing_buffer_pct: 10 },
    { id: "p2", price_display_usd: 500, base_price_usd: null, sale_price_usd: null, pricing_model_version: null },
    { id: "p3", price_display_usd: 1115, base_price_usd: 1000, sale_price_usd: 890, sale_base_price_usd: 800 },
  ];
  it("allocates the coupon proportionally and reconciles exactly", () => {
    const s = buildLinePricingSnapshots(
      [{ productId: "p1", unitPriceCents: 111500 }, { productId: "p2", unitPriceCents: 50000 }],
      products, [], 16150
    );
    expect(s.map((x) => x.merchandise_discount_cents)).toEqual([11150, 5000]);
    expect(s[0]).toMatchObject({ pricing_basis: "embedded_buffer", pricing_retail_price_usd: 1115, pricing_base_price_usd: 1000, merchandise_net_cents: 100350, adjusted_merchandise_cents: 90000 });
    expect(s[1]).toMatchObject({ pricing_basis: "no_buffer", pricing_base_price_usd: 500, merchandise_net_cents: 45000, adjusted_merchandise_cents: 45000 });
    expect(s.reduce((t, x) => t + (x.merchandise_net_cents ?? 0), 0)).toBe(161500 - 16150);
  });
  it("uses the sale price and sale base when the product is on sale", () => {
    const [s] = buildLinePricingSnapshots([{ productId: "p3", unitPriceCents: 89000 }], products, [], 0);
    expect(s).toMatchObject({ pricing_retail_price_usd: 890, pricing_base_price_usd: 800, adjusted_merchandise_cents: 80000 });
  });
  it("treats an event price below retail as a discount, keeping the base ratio", () => {
    const [s] = buildLinePricingSnapshots([{ productId: "p1", unitPriceCents: 100350 }], products, [], 0);
    expect(s).toMatchObject({ merchandise_discount_cents: 11150, adjusted_merchandise_cents: 90000 });
  });
  it("marks unlinked lines unknown (adjusted = actual)", () => {
    const [s] = buildLinePricingSnapshots([{ productId: null, unitPriceCents: 2000 }], products, [], 0);
    expect(s).toMatchObject({ pricing_basis: "unknown", adjusted_merchandise_cents: 2000 });
  });
});

describe("computeBufferPerformance", () => {
  const row = (o: Partial<BufferRow>): BufferRow => ({ orderId: "o1", transactionDate: "2026-12-20T00:00:00Z", type: "sale", paymentMethod: "Card", productRevenue: 111500, netProcessingFee: 4126, netCustomerFee: 0, insurance: 0, ...o });
  const lines = new Map<string, BufferOrderLine[]>([["o1", [{ order_id: "o1", line_total: 1115, price_usd: 1115, quantity: 1, ...snap(1115, 1000) }]]]);
  it("matches the spec example: $115 buffer, $52.41 covered, $62.59 surplus", () => {
    const p = computeBufferPerformance([row({})], lines, new Map([["o1", 1115]]));
    expect(p).toMatchObject({ merchandiseCents: 111500, adjustedMerchandiseCents: 100000, realizedBufferCents: 11500, processingFeeCents: 4126, insuranceExpenseCents: 1115, coveredExpenseCents: 5241, varianceCents: 6259, provisional: false });
    expect(p.effectiveExpenseRatePct).toBe(4.7);
  });
  it("is provisional when the fee or insurance expense is unknown", () => {
    expect(computeBufferPerformance([row({ netProcessingFee: null })], lines, new Map([["o1", 1115]])).provisional).toBe(true);
    expect(computeBufferPerformance([row({})], lines, new Map()).incompleteOrders).toBe(1);
  });
  it("ignores legacy lines' expenses (no buffer to compare)", () => {
    const legacy = new Map<string, BufferOrderLine[]>([["o1", [{ order_id: "o1", line_total: 1115, price_usd: 1115, quantity: 1 }]]]);
    const p = computeBufferPerformance([row({})], legacy, new Map([["o1", 1115]]));
    expect(p).toMatchObject({ realizedBufferCents: 0, coveredExpenseCents: 0, varianceCents: null, ordersWithEmbeddedBuffer: 0 });
  });
});
