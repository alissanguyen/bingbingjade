/**
 * Actual vs adjusted merchandise revenue — ONE model for every product,
 * whether or not it belongs to an inventory batch, used by:
 *   - order creation (snapshot of the line's retail and base price)
 *   - inventory investment attribution (batches and individual items)
 *   - the pricing-buffer performance report (all products)
 *   - the admin order detail breakdown
 *
 * Definitions (all cents, signed: refunds are negative):
 *
 *   actual merchandise revenue   what the business actually earned on the
 *                                merchandise after discounts and refunds,
 *                                excluding tax and shipping — taken from the
 *                                Sales & Tax report rows, never re-derived here
 *   adjusted merchandise revenue actual × base ÷ retail, using the line's
 *                                snapshot (sale base when sold on sale) — the
 *                                share attributable to the preserved base
 *                                selling price; a management metric only
 *   realized embedded buffer     actual − adjusted
 *
 * Discounts (campaign events, coupons, referral) are true merchandise
 * discounts, so they reduce base and buffer proportionally — that is what
 * the single ratio does. Store credit, deposits and sourcing credits are
 * payment tenders, not discounts: they never reduce merchandise revenue.
 *
 * Lines created before migration_140 have no snapshot. Their prices had no
 * embedded buffer, so adjusted = actual — no buffer is subtracted
 * retroactively.
 */

import { allocateCents, toCents, type Cents } from "@/lib/inventory-investments/money";
import type { PricingBuffers } from "./engine";

export type PricingBasis = "embedded_buffer" | "no_buffer" | "unknown";

/** The order_items snapshot columns this module reads. */
export interface LinePricingSnapshot {
  pricing_retail_price_usd?: number | string | null;
  pricing_base_price_usd?: number | string | null;
  pricing_basis?: PricingBasis | string | null;
}

/** base ÷ retail as an exact cents ratio; null → no buffer (ratio 1). */
export function baseRatio(s: LinePricingSnapshot | null | undefined): { base: Cents; retail: Cents } | null {
  if (!s || s.pricing_basis !== "embedded_buffer") return null;
  const retail = toCents(s.pricing_retail_price_usd ?? null);
  const base = toCents(s.pricing_base_price_usd ?? null);
  if (retail === null || base === null || retail <= 0 || base <= 0 || base >= retail) return null;
  return { base, retail };
}

/** Half-up (away from zero) rounding of a × num ÷ den in cents. */
function mulDivRound(a: Cents, num: number, den: number): Cents {
  const sign = a < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(a) * num * 2 + den) / (den * 2));
}

export function adjustedMerchandiseCents(actualCents: Cents, s: LinePricingSnapshot | null | undefined): Cents {
  const r = baseRatio(s);
  return r ? mulDivRound(actualCents, r.base, r.retail) : actualCents;
}

export function splitMerchandise(actualCents: Cents, s: LinePricingSnapshot | null | undefined) {
  const adjusted = adjustedMerchandiseCents(actualCents, s);
  return { actualCents, adjustedCents: adjusted, bufferCents: actualCents - adjusted, hasEmbeddedBuffer: baseRatio(s) !== null };
}

// ── Snapshot at order creation ─────────────────────────────────────────────

export interface ProductPricingRow {
  id: string;
  price_display_usd?: number | string | null;
  sale_price_usd?: number | string | null;
  base_price_usd?: number | string | null;
  sale_base_price_usd?: number | string | null;
  pricing_model_version?: string | null;
  pricing_buffer_pct?: number | string | null;
  pricing_buffer_breakdown?: PricingBuffers | null;
}

export interface OptionPricingRow {
  id: string;
  price_usd?: number | string | null;
  base_price_usd?: number | string | null;
}

export interface SnapshotLine {
  productId: string | null;
  optionId?: string | null;
  /** What this line was sold for, before order-level discounts (event price included). */
  unitPriceCents: Cents;
  quantity?: number;
}

export interface LinePricingColumns {
  pricing_retail_price_usd: number | null;
  pricing_base_price_usd: number | null;
  pricing_basis: PricingBasis;
  pricing_model_version: string | null;
  pricing_buffer_pct: number | null;
  pricing_buffer_breakdown: PricingBuffers | null;
  merchandise_discount_cents: number | null;
  merchandise_net_cents: number | null;
  adjusted_merchandise_cents: number | null;
}

/**
 * The applicable retail price and its base for a line — mirrors checkout's
 * price resolution (lib/checkout/cart-pricing.ts): an option's own price,
 * else the product's sale price when set (options without their own price
 * use the regular price), else the regular price.
 */
export function applicablePrice(
  product: ProductPricingRow | undefined,
  option: OptionPricingRow | undefined
): { retail: Cents | null; base: Cents | null } {
  if (!product) return { retail: null, base: null };
  if (option && option.price_usd != null) {
    return { retail: toCents(option.price_usd), base: toCents(option.base_price_usd ?? null) };
  }
  if (!option && product.sale_price_usd != null) {
    return { retail: toCents(product.sale_price_usd), base: toCents(product.sale_base_price_usd ?? null) };
  }
  return { retail: toCents(product.price_display_usd ?? null), base: toCents(product.base_price_usd ?? null) };
}

/**
 * Pricing snapshot for each line of a new order. `merchandiseDiscountCents`
 * is the order-level true discount (coupon / referral / welcome / campaign
 * code — NOT store credit or deposits); it is split across lines in
 * proportion to their price with a largest-remainder split, so the lines
 * reconcile exactly to the order.
 */
export function buildLinePricingSnapshots(
  lines: SnapshotLine[],
  products: ProductPricingRow[],
  options: OptionPricingRow[],
  merchandiseDiscountCents: Cents
): LinePricingColumns[] {
  const pById = new Map(products.map((p) => [p.id, p]));
  const oById = new Map(options.map((o) => [o.id, o]));
  const paid = lines.map((l) => Math.max(0, Math.round(l.unitPriceCents)) * (l.quantity ?? 1));
  const totalPaid = paid.reduce((s, c) => s + c, 0);
  const discount = Math.max(0, Math.min(Math.round(merchandiseDiscountCents || 0), totalPaid));
  const discountParts = allocateCents(discount, paid);

  return lines.map((l, i) => {
    const product = l.productId ? pById.get(l.productId) : undefined;
    const option = l.optionId ? oById.get(l.optionId) : undefined;
    const qty = l.quantity ?? 1;
    const { retail, base } = applicablePrice(product, option);
    const net = paid[i] - discountParts[i];

    if (retail === null || retail <= 0) {
      return {
        pricing_retail_price_usd: null, pricing_base_price_usd: null, pricing_basis: "unknown",
        pricing_model_version: product?.pricing_model_version ?? null, pricing_buffer_pct: null, pricing_buffer_breakdown: null,
        merchandise_discount_cents: discountParts[i], merchandise_net_cents: net, adjusted_merchandise_cents: net,
      };
    }
    // Event price below the applicable retail is a merchandise discount too.
    const eventDiscount = Math.max(0, retail * qty - paid[i]);
    const embedded = base !== null && base > 0 && base < retail;
    const snapshot: LinePricingColumns = {
      pricing_retail_price_usd: retail / 100,
      pricing_base_price_usd: (embedded ? base : retail) / 100,
      pricing_basis: embedded ? "embedded_buffer" : "no_buffer",
      pricing_model_version: product?.pricing_model_version ?? null,
      pricing_buffer_pct: embedded && product?.pricing_buffer_pct != null ? Number(product.pricing_buffer_pct) : null,
      pricing_buffer_breakdown: embedded ? product?.pricing_buffer_breakdown ?? null : null,
      merchandise_discount_cents: eventDiscount + discountParts[i],
      merchandise_net_cents: net,
      adjusted_merchandise_cents: net,
    };
    snapshot.adjusted_merchandise_cents = adjustedMerchandiseCents(net, snapshot);
    return snapshot;
  });
}

/** Discount sources that are payment tenders, not merchandise discounts. */
export const TENDER_DISCOUNT_SOURCES = new Set(["store_credit"]);

// ── Buffer performance ─────────────────────────────────────────────────────

export interface BufferRow {
  orderId: string | null;
  transactionDate: string | null;
  type: string;
  paymentMethod: string;
  productRevenue: Cents | null;
  netProcessingFee: Cents | null;
  netCustomerFee: Cents | null;
  insurance: Cents | null;
}

export interface BufferOrderLine extends LinePricingSnapshot {
  order_id: string;
  line_total: number | string | null;
  price_usd: number | string | null;
  quantity: number | null;
}

export interface BufferPerformance {
  orders: number;
  ordersWithEmbeddedBuffer: number;
  merchandiseCents: Cents;
  adjustedMerchandiseCents: Cents;
  realizedBufferCents: Cents;
  /** Actual processing fees + insurance expense the buffer is meant to cover, on embedded-buffer lines. */
  coveredExpenseCents: Cents;
  processingFeeCents: Cents;
  insuranceExpenseCents: Cents;
  /** realized buffer − covered expenses (positive = surplus). Null when incomplete data prevents it. */
  varianceCents: Cents | null;
  /** covered expenses ÷ merchandise on embedded-buffer lines, percent. */
  effectiveExpenseRatePct: number | null;
  effectiveProcessingRatePct: number | null;
  effectiveInsuranceRatePct: number | null;
  incompleteOrders: number;
  provisional: boolean;
  byPaymentMethod: { method: string; merchandiseCents: Cents; bufferCents: Cents; processingFeeCents: Cents; orders: number }[];
}

const MERCH_TYPES = new Set(["sale", "refund", "store_credit_refund", "refund_failure"]);

function lineWeight(l: BufferOrderLine): number {
  const lt = toCents(l.line_total);
  if (lt !== null) return lt;
  const p = toCents(l.price_usd);
  return p !== null ? p * (l.quantity ?? 1) : 0;
}

/**
 * Realized buffer vs the actual expenses it is meant to cover, for report
 * rows dated in the period. Only captured money events produce rows, so
 * authorized-but-uncaptured orders never count. Order-level fees and
 * insurance are split across lines by merchandise share; only the shares of
 * lines whose price embeds a buffer are compared with the buffer (legacy
 * lines charged those costs separately, if at all).
 *
 *   covered expenses = (actual processing fee − customer-paid fee)
 *                    + (actual insurance expense − customer-paid insurance)
 */
export function computeBufferPerformance(
  rows: BufferRow[],
  linesByOrder: Map<string, BufferOrderLine[]>,
  insuranceExpenseByOrder: Map<string, Cents | null>
): BufferPerformance {
  const out: BufferPerformance = {
    orders: 0, ordersWithEmbeddedBuffer: 0, merchandiseCents: 0, adjustedMerchandiseCents: 0, realizedBufferCents: 0,
    coveredExpenseCents: 0, processingFeeCents: 0, insuranceExpenseCents: 0, varianceCents: null,
    effectiveExpenseRatePct: null, effectiveProcessingRatePct: null, effectiveInsuranceRatePct: null,
    incompleteOrders: 0, provisional: false, byPaymentMethod: [],
  };
  const seenOrders = new Set<string>();
  const embeddedOrders = new Set<string>();
  const incomplete = new Set<string>();
  const insuranceCounted = new Set<string>();
  let embeddedMerch = 0;
  const byMethod = new Map<string, BufferPerformance["byPaymentMethod"][number] & { orderSet: Set<string> }>();

  for (const r of rows) {
    if (!r.orderId || !MERCH_TYPES.has(r.type)) continue;
    const lines = linesByOrder.get(r.orderId) ?? [];
    const weights = lines.map(lineWeight);
    const merch = r.productRevenue ?? 0;
    if (r.productRevenue === null) incomplete.add(r.orderId);
    seenOrders.add(r.orderId);

    const merchParts = lines.length ? allocateCents(merch, weights) : [merch];
    const feeNet = (r.netProcessingFee ?? 0) - (r.netCustomerFee ?? 0);
    if (r.netProcessingFee === null && r.type === "sale") incomplete.add(r.orderId);
    const feeParts = lines.length ? allocateCents(feeNet, weights) : [feeNet];

    let insuranceNet = 0;
    const insuranceExpense = insuranceExpenseByOrder.get(r.orderId);
    if (r.type === "sale" && !insuranceCounted.has(r.orderId)) {
      insuranceCounted.add(r.orderId);
      if (insuranceExpense === undefined || insuranceExpense === null) incomplete.add(r.orderId);
      insuranceNet = (insuranceExpense ?? 0) - (r.insurance ?? 0);
    }
    const insParts = lines.length ? allocateCents(insuranceNet, weights) : [insuranceNet];

    let rowBuffer = 0;
    let rowFee = 0;
    (lines.length ? lines : [null]).forEach((line, i) => {
      const split = splitMerchandise(merchParts[i], line);
      out.merchandiseCents += split.actualCents;
      out.adjustedMerchandiseCents += split.adjustedCents;
      out.realizedBufferCents += split.bufferCents;
      rowBuffer += split.bufferCents;
      if (split.hasEmbeddedBuffer) {
        embeddedOrders.add(r.orderId as string);
        embeddedMerch += split.actualCents;
        out.processingFeeCents += feeParts[i];
        out.insuranceExpenseCents += insParts[i];
        rowFee += feeParts[i];
      }
    });

    const key = r.paymentMethod || "Unknown";
    let m = byMethod.get(key);
    if (!m) { m = { method: key, merchandiseCents: 0, bufferCents: 0, processingFeeCents: 0, orders: 0, orderSet: new Set() }; byMethod.set(key, m); }
    m.merchandiseCents += merch;
    m.bufferCents += rowBuffer;
    m.processingFeeCents += rowFee;
    m.orderSet.add(r.orderId);
  }

  out.orders = seenOrders.size;
  out.ordersWithEmbeddedBuffer = embeddedOrders.size;
  out.coveredExpenseCents = out.processingFeeCents + out.insuranceExpenseCents;
  out.incompleteOrders = [...incomplete].filter((o) => embeddedOrders.has(o)).length;
  out.provisional = out.incompleteOrders > 0;
  out.varianceCents = embeddedOrders.size > 0 ? out.realizedBufferCents - out.coveredExpenseCents : null;
  const pct = (n: number) => (embeddedMerch > 0 ? Math.round((n / embeddedMerch) * 10000) / 100 : null);
  out.effectiveExpenseRatePct = pct(out.coveredExpenseCents);
  out.effectiveProcessingRatePct = pct(out.processingFeeCents);
  out.effectiveInsuranceRatePct = pct(out.insuranceExpenseCents);
  out.byPaymentMethod = [...byMethod.values()]
    .map(({ orderSet, ...m }) => ({ ...m, orders: orderSet.size }))
    .sort((a, b) => b.merchandiseCents - a.merchandiseCents);
  return out;
}
