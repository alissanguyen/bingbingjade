/**
 * Order money model shared by Order Details, the Orders list and Full
 * Detailed Accounting. Pure core (analyzeOrderMoney) + a server loader.
 *
 * Four things are kept apart:
 *   - Operational sales  — order value, minus monetary refunds and store
 *     credit given back. Store credit REDEEMED on an order is a sale.
 *   - Cash flow          — money received minus money sent back. Store
 *     credit refunds never reduce cash; store credit redeemed is not cash.
 *   - Store credit liability — issued (refund-like vs promotional),
 *     redeemed, restored, revoked / expired, and outstanding balance.
 *   - Tax reporting      — lib/sales-report (money events by date, Stripe
 *     as the source of truth); not computed here.
 *
 * Cancelled / refunded orders count only what was kept (e.g. a Stripe fee
 * or shipping the customer wasn't refunded). A cancelled order with money in
 * and no monetary refund, store credit or Stripe refund to explain it is
 * flagged for manual reconciliation — never silently treated as $0 sales.
 */

import {
  computeOrderRevenue,
  isRefundRow,
  ordersWithRefundRows,
  REFUND_LIKE_STORE_CREDIT_REASONS,
  type OrderPaymentLedgerRow,
  type ClaimRefundLedgerRow,
  type OrderRevenueBreakdown,
  type RevenueReconciliation,
  type StoreCreditReasonForRevenue,
} from "@/lib/revenue";

export interface MoneyOrder {
  id: string;
  order_number: string | null;
  order_status: string | null;
  status: string | null;
  amount_total: number | null;
  store_credit_used_cents: number | null;
  created_at: string;
  stripe_payment_intent_id: string | null;
}
export type MoneyPayment = OrderPaymentLedgerRow & { order_id: string | null; payment_date: string | null };
export type MoneyClaimRefund = ClaimRefundLedgerRow & { order_id: string | null; initiated_at: string | null };
export interface MoneyStoreCredit {
  id: string;
  source_order_id: string | null;
  reason: string;
  original_amount_cents: number;
  remaining_amount_cents: number;
  status: string;
  issued_at: string;
}
export interface MoneyCreditTxn {
  store_credit_id: string;
  order_id: string | null;
  transaction_type: string;
  amount_cents: number;
  created_at: string;
}
export interface MoneyStripeTxn {
  payment_intent_id: string | null;
  reporting_category: string | null;
  amount_cents: number;
  created_at_stripe?: string | null;
}

export interface CancelledOrderMoney {
  orderId: string;
  orderNumber: string | null;
  orderDate: string;
  /** What came in: cash (ledger, else Stripe's charge) + store credit redeemed on it. */
  paidInCents: number;
  /** Net sales kept on the order, all periods together (null = unexplained). */
  keptCents: number | null;
  /** Refund-like store credit issued from this order. */
  creditIssuedCents: number;
  reconciliation: RevenueReconciliation | null;
}

/**
 * A dated change to sales, so each report period shows what happened in it
 * and a refund in a later period never rewrites an earlier one:
 *  - cancelled_sale  +  a cancelled / refunded order that was paid counts as
 *                       a sale at its order date, for what was paid in;
 *  - money_refund    -  every monetary refund (Stripe, Zelle / manual,
 *                       claims), live or cancelled order, at its refund date;
 *  - credit_restored -  store credit returned to the customer after a
 *                       cancellation, at the restore date.
 * Refund-like store credits issued from an order are the fourth kind; the
 * reports read those from store_credits by issue date.
 */
export interface SalesEvent extends DatedCents {
  kind: "cancelled_sale" | "money_refund" | "credit_restored";
}

export interface DatedCents { orderId: string | null; date: string; cents: number }

export interface StoreCreditActivity {
  date: string;
  kind: "issued_refund" | "issued_promotional" | "redeemed" | "restored" | "revoked" | "expired" | "adjusted_up" | "adjusted_down";
  cents: number; // always positive; the kind carries the direction
  /** For issued / adjusted: whether the credit is a refund of an order (vs promotional). */
  refundLike?: boolean;
  storeCreditId: string;
  orderId: string | null;
}

export interface OrderMoneyAnalysis {
  byOrder: Map<string, OrderRevenueBreakdown>;
  cancelled: CancelledOrderMoney[];
  /** Dated sales events (see SalesEvent); cents are always positive. */
  salesEvents: SalesEvent[];
  storeCreditActivity: StoreCreditActivity[];
  /** Point-in-time: remaining balance of active credits. */
  storeCreditOutstandingCents: number;
  /**
   * Credits whose remaining balance doesn't match their own transaction
   * history (issued + adjustments + restores − redemptions − revocations,
   * holds included). A balance above the original amount is fine when an
   * adjustment explains it.
   */
  storeCreditAnomalies: { storeCreditId: string; originalCents: number; remainingCents: number; expectedCents: number }[];
  /** Cancelled orders with money in that no refund or store credit explains. */
  needsReconciliation: { orderId: string; orderNumber: string | null; reconciliation: RevenueReconciliation }[];
  /** Orders whose ledger refunds differ from Stripe's (fixed by "Sync refunds from Stripe"). */
  pendingRefundSync: { orderId: string; orderNumber: string | null; cents: number }[];
  /** Orders that have settled refund rows (for ledgerRowCashCents). */
  ordersWithRefundRows: Set<string>;
}

const CANCELLED = new Set(["order_cancelled", "order_refunded"]);
const NOT_SETTLED = new Set(["failed", "pending"]);
const cents = (v: number | string | null | undefined) => (v == null || v === "" ? 0 : Math.round(Number(v) * 100));
const isRefundLike = (reason: string) => REFUND_LIKE_STORE_CREDIT_REASONS.has(reason as StoreCreditReasonForRevenue);

function groupBy<T>(rows: T[], key: (r: T) => string | null | undefined): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (!k) continue;
    const l = m.get(k);
    if (l) l.push(r); else m.set(k, [r]);
  }
  return m;
}

export function analyzeOrderMoney(input: {
  orders: MoneyOrder[];
  payments: MoneyPayment[];
  claimRefunds: MoneyClaimRefund[];
  storeCredits: MoneyStoreCredit[];
  creditTxns: MoneyCreditTxn[];
  stripeTxns?: MoneyStripeTxn[] | null;
}): OrderMoneyAnalysis {
  const paysByOrder = groupBy(input.payments, (p) => p.order_id);
  const claimsByOrder = groupBy(input.claimRefunds, (c) => c.order_id);
  const stripeByPi = groupBy(input.stripeTxns ?? [], (t) => t.payment_intent_id);

  const creditIssuedByOrder = new Map<string, number>();
  for (const c of input.storeCredits) {
    if (!c.source_order_id || !isRefundLike(c.reason)) continue;
    creditIssuedByOrder.set(c.source_order_id, (creditIssuedByOrder.get(c.source_order_id) ?? 0) + Math.max(0, c.original_amount_cents));
  }
  const restoredByOrder = new Map<string, number>();
  for (const t of input.creditTxns) {
    if (t.transaction_type !== "restored" || !t.order_id) continue;
    restoredByOrder.set(t.order_id, (restoredByOrder.get(t.order_id) ?? 0) + Math.abs(t.amount_cents));
  }

  const byOrder = new Map<string, OrderRevenueBreakdown>();
  const cancelled: CancelledOrderMoney[] = [];
  const salesEvents: SalesEvent[] = [];
  const needsReconciliation: OrderMoneyAnalysis["needsReconciliation"] = [];
  const pendingRefundSync: OrderMoneyAnalysis["pendingRefundSync"] = [];

  for (const o of input.orders) {
    const pays = paysByOrder.get(o.id) ?? [];
    const claims = claimsByOrder.get(o.id) ?? [];
    const st = o.stripe_payment_intent_id ? stripeByPi.get(o.stripe_payment_intent_id) : undefined;
    const stripeRefundTxns = (st ?? []).filter((t) => t.reporting_category === "refund");
    const stripe = input.stripeTxns && st
      ? {
          chargedCents: st.filter((t) => t.reporting_category === "charge").reduce((s, t) => s + t.amount_cents, 0),
          refundedCents: -stripeRefundTxns.reduce((s, t) => s + t.amount_cents, 0),
        }
      : null;
    const creditIssued = creditIssuedByOrder.get(o.id) ?? 0;
    const restored = restoredByOrder.get(o.id) ?? 0;
    const rev = computeOrderRevenue(
      { amountTotalCents: o.amount_total, storeCreditUsedCents: o.store_credit_used_cents, orderStatus: o.order_status },
      pays,
      claims,
      { storeCreditRefundCents: creditIssued + restored, stripe },
    );
    byOrder.set(o.id, rev);
    if (rev.reconciliation?.code === "cancelled_payment_unexplained") needsReconciliation.push({ orderId: o.id, orderNumber: o.order_number, reconciliation: rev.reconciliation });
    else if (rev.reconciliation?.code === "refund_sync_needed") pendingRefundSync.push({ orderId: o.id, orderNumber: o.order_number, cents: rev.reconciliation.cents });

    // Money refunds, dated, from the same source computeOrderRevenue used for
    // the amount: ledger refund rows (or the older 'refunded' label) + claims,
    // or Stripe's refund records when the ledger has none.
    const hasRefundRows = pays.some((p) => isRefundRow(p) && !NOT_SETTLED.has(p.payment_status));
    const useStripe = !!stripe && !hasRefundRows && stripe.refundedCents > 0;
    const refunds: DatedCents[] = [];
    if (useStripe) {
      for (const t of stripeRefundTxns) refunds.push({ orderId: o.id, date: t.created_at_stripe ?? o.created_at, cents: Math.abs(t.amount_cents) });
    } else {
      for (const p of pays) {
        if (NOT_SETTLED.has(p.payment_status)) continue;
        if (isRefundRow(p)) refunds.push({ orderId: o.id, date: p.payment_date ?? o.created_at, cents: Math.abs(cents(p.amount_paid_usd)) });
        else if (p.payment_status === "refunded" && !hasRefundRows) refunds.push({ orderId: o.id, date: p.payment_date ?? o.created_at, cents: cents(p.amount_paid_usd) });
      }
      for (const c of claims) if (c.status === "succeeded") refunds.push({ orderId: o.id, date: c.initiated_at ?? o.created_at, cents: cents(c.amount_usd) });
    }
    // Keep the dated events equal to the order's refund total (e.g. a claims
    // refund outside Stripe on a Stripe-sourced order).
    const gap = rev.monetaryRefundCents - refunds.reduce((s, r) => s + r.cents, 0);
    if (gap !== 0) refunds.push({ orderId: o.id, date: refunds.at(-1)?.date ?? o.created_at, cents: gap });
    for (const r of refunds) if (r.cents !== 0) salesEvents.push({ ...r, kind: "money_refund" });

    if (CANCELLED.has(o.order_status ?? "")) {
      const paidIn = rev.cashCollectedCents + rev.storeCreditAppliedCents;
      if (paidIn > 0) salesEvents.push({ orderId: o.id, date: o.created_at, cents: paidIn, kind: "cancelled_sale" });
      if (paidIn > 0 || creditIssued > 0 || rev.reconciliation?.code === "cancelled_payment_unexplained") {
        cancelled.push({
          orderId: o.id,
          orderNumber: o.order_number,
          orderDate: o.created_at,
          paidInCents: paidIn,
          keptCents: rev.netSalesCents,
          creditIssuedCents: creditIssued,
          reconciliation: rev.reconciliation,
        });
      }
    }
  }
  for (const t of input.creditTxns) {
    if (t.transaction_type === "restored" && t.amount_cents !== 0) {
      salesEvents.push({ orderId: t.order_id, date: t.created_at, cents: Math.abs(t.amount_cents), kind: "credit_restored" });
    }
  }

  // Store credit liability activity.
  const creditById = new Map(input.storeCredits.map((c) => [c.id, c]));
  const storeCreditActivity: StoreCreditActivity[] = [];
  for (const c of input.storeCredits) {
    storeCreditActivity.push({ date: c.issued_at, kind: isRefundLike(c.reason) ? "issued_refund" : "issued_promotional", cents: Math.max(0, c.original_amount_cents), storeCreditId: c.id, orderId: c.source_order_id, refundLike: isRefundLike(c.reason) });
  }
  for (const t of input.creditTxns) {
    const credit = creditById.get(t.store_credit_id);
    if (!credit) continue;
    const kind: StoreCreditActivity["kind"] | null = t.transaction_type === "redeemed" ? "redeemed"
      : t.transaction_type === "restored" ? "restored"
      : t.transaction_type === "revoked" ? "revoked"
      : t.transaction_type === "expired" ? "expired"
      : t.transaction_type === "adjusted" ? (t.amount_cents >= 0 ? "adjusted_up" : "adjusted_down")
      : null; // issued is taken from store_credits; reserved / released are holds, not movements
    if (kind) storeCreditActivity.push({ date: t.created_at, kind, cents: Math.abs(t.amount_cents), storeCreditId: t.store_credit_id, orderId: t.order_id, refundLike: isRefundLike(credit.reason) });
  }
  const storeCreditOutstandingCents = input.storeCredits.filter((c) => c.status === "active").reduce((s, c) => s + Math.max(0, c.remaining_amount_cents), 0);
  // Expected balance from the credit's own history. The 'issued' transaction
  // duplicates original_amount_cents, so start from original and skip it.
  const txnsByCredit = groupBy(input.creditTxns, (t) => t.store_credit_id);
  const storeCreditAnomalies = input.storeCredits
    .map((c) => {
      const txns = txnsByCredit.get(c.id) ?? [];
      const hasIssued = txns.some((t) => t.transaction_type === "issued");
      const expectedCents = (hasIssued ? 0 : c.original_amount_cents) + txns.reduce((s, t) => s + t.amount_cents, 0);
      return { storeCreditId: c.id, originalCents: c.original_amount_cents, remainingCents: c.remaining_amount_cents, expectedCents };
    })
    .filter((a) => a.remainingCents !== a.expectedCents);

  return {
    byOrder, cancelled, salesEvents, storeCreditActivity, storeCreditOutstandingCents, storeCreditAnomalies, needsReconciliation, pendingRefundSync,
    ordersWithRefundRows: ordersWithRefundRows(input.payments),
  };
}

/** Sales events in range, summed by kind. */
export function salesEventTotals(events: SalesEvent[], from: string | null, to: string | null) {
  const t = { cancelledSaleCents: 0, moneyRefundCents: 0, creditRestoredCents: 0 };
  for (const e of events) {
    if ((from && e.date < from) || (to && e.date > to)) continue;
    if (e.kind === "cancelled_sale") t.cancelledSaleCents += e.cents;
    else if (e.kind === "money_refund") t.moneyRefundCents += e.cents;
    else t.creditRestoredCents += e.cents;
  }
  return t;
}

/** Sum of dated amounts within [fromIso, toIso] (inclusive; either may be null). */
export function sumInRange(rows: { date: string; cents: number }[], from: string | null, to: string | null): number {
  return rows.filter((r) => (!from || r.date >= from) && (!to || r.date <= to)).reduce((s, r) => s + r.cents, 0);
}

export function storeCreditSummary(activity: StoreCreditActivity[], from: string | null, to: string | null) {
  const inRange = activity.filter((a) => (!from || a.date >= from) && (!to || a.date <= to));
  const sum = (k: StoreCreditActivity["kind"], refundLike?: boolean) =>
    inRange.filter((a) => a.kind === k && (refundLike === undefined || !!a.refundLike === refundLike)).reduce((s, a) => s + a.cents, 0);
  return {
    // Manual adjustments add to (or take from) what was issued, by the credit's type.
    issuedRefundCents: sum("issued_refund") + sum("adjusted_up", true) - sum("adjusted_down", true),
    issuedPromotionalCents: sum("issued_promotional") + sum("adjusted_up", false) - sum("adjusted_down", false),
    adjustedNetCents: sum("adjusted_up") - sum("adjusted_down"),
    redeemedCents: sum("redeemed"),
    restoredCents: sum("restored"),
    revokedOrExpiredCents: sum("revoked") + sum("expired"),
  };
}
