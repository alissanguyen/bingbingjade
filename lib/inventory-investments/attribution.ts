/**
 * Order-line financial attribution for inventory investments.
 *
 * Source of truth for money events is the Sales & Tax report engine
 * (lib/sales-report/build.ts → ReportRow): one row per dated money event
 * (sale, refund, store-credit refund, chargeback…), reconciled against
 * Stripe's balance-transaction ledger when synced, with sales tax already
 * split out. Authorized-only / failed / unpaid payments never produce a
 * row, so they can never count as proceeds here either.
 *
 * Definition — NET ATTRIBUTABLE PROCEEDS of one report row:
 *
 *   merchandise revenue (after discount; negative on refunds)
 *   + customer-paid transaction / installment fee (net of fee refunds)
 *   − actual processing fee (Stripe/PayPal, net of fee reversals)
 *   + chargeback / dispute-reversal amount − dispute fee
 *
 * Excluded on purpose: sales tax (a liability, never revenue), shipping
 * and insurance charged (pass-through to fulfillment, costed in
 * order_fulfillment_costs, not inventory), store credit tenders (the
 * merchandise revenue is still recognised; the credit itself is a
 * liability), and Stripe payouts (cash movement, not a sale).
 *
 * The processing-fee line uses the customer-paid fee and the real fee
 * together, so the fee is neither assumed absorbed nor counted twice: an
 * exactly-recovered fee nets to zero.
 *
 * Multi-item orders: each row is split across the order's lines by each
 * line's share of the order's merchandise subtotal (line_total), using a
 * largest-remainder split so the parts reconcile to the row exactly.
 * Lines that aren't inventory investments (e.g. an add-on string) keep
 * their share — nothing is counted toward every product in the order.
 *
 * Adjusted merchandise revenue (lib/pricing/line-revenue.ts): each line's
 * share is also split into the part attributable to its preserved base
 * selling price and the embedded pricing buffer, using the line's own
 * snapshot. Lines without a snapshot (sold before embedded buffers) are
 * all base. Neither number needs an allocated acquisition cost.
 */

import type { ReportRow } from "@/lib/sales-report/types";
import { allocateCents, toCents, type Cents } from "./money";
import type { RecoveryEventKind } from "./recovery";
import { splitMerchandise, type LinePricingSnapshot } from "@/lib/pricing/line-revenue";

export interface AttributionOrderItem extends LinePricingSnapshot {
  order_id: string;
  product_id: string | null;
  line_total: number | string | null;
  price_usd: number | string | null;
  quantity: number | null;
}

export interface ProductMoneyEvent {
  date: string | null;
  kind: RecoveryEventKind;
  label: string;
  orderId: string;
  orderNumber: string | null;
  merchandiseCents: Cents;
  /** Share of merchandiseCents attributable to the preserved base selling price. */
  adjustedMerchandiseCents?: Cents;
  feeAdjustmentCents: Cents;
  proceedsCents: Cents;
  /** Amount derived from a conservative fallback (refund split unknown, etc). */
  estimated: boolean;
}

export interface ProductAttribution {
  productId: string;
  events: ProductMoneyEvent[];
  /** Merchandise revenue on sale rows (after discount, before refunds). */
  grossMerchandiseCents: Cents;
  /** Merchandise revenue after refunds / chargebacks. */
  realizedMerchandiseCents: Cents;
  /**
   * Realized merchandise attributable to preserved base selling prices
   * (management metric). Absent = no embedded buffer (equals realized).
   */
  adjustedMerchandiseCents?: Cents;
  /** realizedMerchandiseCents − adjustedMerchandiseCents. */
  realizedBufferCents?: Cents;
  /** Actual processing fees (net of reversals) on this product's share. */
  processingFeeCents?: Cents;
  /** Customer-paid fees minus actual processing fees (negative = unrecovered cost). */
  feeAdjustmentCents: Cents;
  netProceedsCents: Cents;
  firstSaleDate: string | null;
  lastSaleDate: string | null;
  saleCount: number;
  incomplete: boolean;
}

interface RowProceeds {
  merchandise: Cents;
  feeAdj: Cents;
  estimated: boolean;
  kind: RecoveryEventKind;
}

const KIND: Record<string, RecoveryEventKind | null> = {
  sale: "sale",
  deposit: "sale",
  additional_payment: "sale",
  refund: "refund",
  store_credit_refund: "refund",
  refund_failure: "adjustment",
  chargeback: "chargeback",
  dispute_reversal: "chargeback",
  account_fee: null,
  unlinked_payment: null,
};

/** Net attributable proceeds of one order-level report row (before line split). */
export function rowProceeds(r: ReportRow): RowProceeds | null {
  const kind = KIND[r.type];
  if (!kind || !r.orderId) return null;
  let estimated = false;
  let merchandise: Cents;

  if (r.productRevenue !== null) {
    merchandise = r.productRevenue;
  } else if (r.type === "sale") {
    // Components incomplete: revenue ex-tax still excludes tax; it may
    // include shipping, so it's an over-estimate — flagged.
    merchandise = r.revenueExTax ?? 0;
    estimated = true;
  } else if (r.type === "refund" || r.type === "store_credit_refund") {
    // Refund split unknown → treat the whole refund (ex-tax when known) as
    // merchandise. Conservative: never overstates recovery.
    merchandise = r.otherRevenue ?? r.revenueExTax ?? r.totalRefund ?? r.paymentOut ?? 0;
    estimated = true;
  } else if (r.type === "refund_failure") {
    merchandise = r.totalRefund ?? 0;
    estimated = true;
  } else {
    merchandise = 0; // deposits / additional payments carry no merchandise of their own; chargebacks use disputeAmount
  }

  const feeAdj =
    (r.netCustomerFee ?? 0) -
    (r.netProcessingFee ?? 0) +
    (r.type === "chargeback" || r.type === "dispute_reversal" ? r.disputeAmount - r.disputeFee : 0);
  if (r.netProcessingFee === null) estimated = true;

  return { merchandise, feeAdj, estimated, kind };
}

function lineCents(i: AttributionOrderItem): Cents {
  const lt = toCents(i.line_total);
  if (lt !== null) return lt;
  const p = toCents(i.price_usd);
  return p !== null ? p * (i.quantity ?? 1) : 0;
}

/**
 * Attribute report rows to products. Only products in `productIds` are
 * returned (others still take their share of each order).
 */
export function attributeToProducts(
  rows: ReportRow[],
  orderItems: AttributionOrderItem[],
  productIds: Set<string>
): Map<string, ProductAttribution> {
  const itemsByOrder = new Map<string, AttributionOrderItem[]>();
  for (const it of orderItems) {
    const l = itemsByOrder.get(it.order_id);
    if (l) l.push(it); else itemsByOrder.set(it.order_id, [it]);
  }

  const out = new Map<string, ProductAttribution>();
  const get = (pid: string) => {
    let a = out.get(pid);
    if (!a) {
      a = {
        productId: pid, events: [], grossMerchandiseCents: 0, realizedMerchandiseCents: 0,
        adjustedMerchandiseCents: 0, realizedBufferCents: 0, processingFeeCents: 0,
        feeAdjustmentCents: 0, netProceedsCents: 0, firstSaleDate: null, lastSaleDate: null,
        saleCount: 0, incomplete: false,
      };
      out.set(pid, a);
    }
    return a;
  };

  for (const r of rows) {
    if (!r.orderId) continue;
    const lines = itemsByOrder.get(r.orderId);
    if (!lines || !lines.some((l) => l.product_id && productIds.has(l.product_id))) continue;
    const p = rowProceeds(r);
    if (!p) continue;

    const weights = lines.map(lineCents);
    const merchParts = allocateCents(p.merchandise, weights);
    const feeParts = allocateCents(p.feeAdj, weights);
    const processingParts = allocateCents(r.netProcessingFee ?? 0, weights);

    lines.forEach((line, idx) => {
      if (!line.product_id || !productIds.has(line.product_id)) return;
      const a = get(line.product_id);
      const merchandiseCents = merchParts[idx];
      const feeAdjustmentCents = feeParts[idx];
      if (merchandiseCents === 0 && feeAdjustmentCents === 0) return;
      const split = splitMerchandise(merchandiseCents, line);
      a.events.push({
        date: r.transactionDate,
        kind: p.kind,
        label: r.type === "sale" ? "Sale" : r.type.replace(/_/g, " "),
        orderId: r.orderId as string,
        orderNumber: r.orderNumber,
        merchandiseCents,
        adjustedMerchandiseCents: split.adjustedCents,
        feeAdjustmentCents,
        proceedsCents: merchandiseCents + feeAdjustmentCents,
        estimated: p.estimated,
      });
      if (r.type === "sale") {
        a.grossMerchandiseCents += merchandiseCents;
        a.saleCount++;
        if (r.transactionDate) {
          if (!a.firstSaleDate || r.transactionDate < a.firstSaleDate) a.firstSaleDate = r.transactionDate;
          if (!a.lastSaleDate || r.transactionDate > a.lastSaleDate) a.lastSaleDate = r.transactionDate;
        }
      }
      a.realizedMerchandiseCents += merchandiseCents;
      a.adjustedMerchandiseCents = (a.adjustedMerchandiseCents ?? 0) + split.adjustedCents;
      a.realizedBufferCents = (a.realizedBufferCents ?? 0) + split.bufferCents;
      a.processingFeeCents = (a.processingFeeCents ?? 0) + processingParts[idx];
      a.feeAdjustmentCents += feeAdjustmentCents;
      a.netProceedsCents += merchandiseCents + feeAdjustmentCents;
      if (p.estimated || !r.transactionDate) a.incomplete = true;
    });
  }
  return out;
}
