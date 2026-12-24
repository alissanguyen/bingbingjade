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
}

export interface CancelledOrderMoney {
  orderId: string;
  orderNumber: string | null;
  orderDate: string;
  /** Net sales kept on the order (null = unexplained, see reconciliation). */
  keptCents: number | null;
  /** Refund-like store credit issued from this order (subtracted by Full Accounting at issue date). */
  creditIssuedCents: number;
  /** What Full Accounting adds to gross sales at the order date: kept + credit issued. */
  salesAddBackCents: number;
  reconciliation: RevenueReconciliation | null;
}

export interface DatedCents { orderId: string | null; date: string; cents: number }

export interface StoreCreditActivity {
  date: string;
  kind: "issued_refund" | "issued_promotional" | "redeemed" | "restored" | "revoked" | "expired" | "adjusted";
  cents: number; // always positive
  storeCreditId: string;
  orderId: string | null;
}

export interface OrderMoneyAnalysis {
  byOrder: Map<string, OrderRevenueBreakdown>;
  cancelled: CancelledOrderMoney[];
  /** Monetary refunds on live (not cancelled) orders, by refund date. */
  liveMonetaryRefunds: DatedCents[];
  storeCreditActivity: StoreCreditActivity[];
  /** Point-in-time: remaining balance of active credits. */
  storeCreditOutstandingCents: number;
  /** Credits whose remaining balance exceeds what was issued (data to check). */
  storeCreditAnomalies: { storeCreditId: string; originalCents: number; remainingCents: number }[];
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
  const liveMonetaryRefunds: DatedCents[] = [];
  const needsReconciliation: OrderMoneyAnalysis["needsReconciliation"] = [];
  const pendingRefundSync: OrderMoneyAnalysis["pendingRefundSync"] = [];

  for (const o of input.orders) {
    const pays = paysByOrder.get(o.id) ?? [];
    const claims = claimsByOrder.get(o.id) ?? [];
    const st = o.stripe_payment_intent_id ? stripeByPi.get(o.stripe_payment_intent_id) : undefined;
    const stripe = input.stripeTxns && st
      ? {
          chargedCents: st.filter((t) => t.reporting_category === "charge").reduce((s, t) => s + t.amount_cents, 0),
          refundedCents: -st.filter((t) => t.reporting_category === "refund").reduce((s, t) => s + t.amount_cents, 0),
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

    if (CANCELLED.has(o.order_status ?? "")) {
      const kept = rev.netSalesCents;
      if ((kept ?? 0) > 0 || creditIssued > 0 || rev.reconciliation?.code === "cancelled_payment_unexplained") {
        cancelled.push({
          orderId: o.id,
          orderNumber: o.order_number,
          orderDate: o.created_at,
          keptCents: kept,
          creditIssuedCents: creditIssued,
          salesAddBackCents: (kept ?? 0) + creditIssued,
          reconciliation: rev.reconciliation,
        });
      }
    } else {
      const hasRows = pays.some((p) => isRefundRow(p) && !NOT_SETTLED.has(p.payment_status));
      for (const p of pays) {
        if (NOT_SETTLED.has(p.payment_status)) continue;
        if (isRefundRow(p)) liveMonetaryRefunds.push({ orderId: o.id, date: p.payment_date ?? o.created_at, cents: Math.abs(cents(p.amount_paid_usd)) });
        else if (p.payment_status === "refunded" && !hasRows) liveMonetaryRefunds.push({ orderId: o.id, date: p.payment_date ?? o.created_at, cents: cents(p.amount_paid_usd) });
      }
      for (const c of claims) if (c.status === "succeeded") liveMonetaryRefunds.push({ orderId: o.id, date: c.initiated_at ?? o.created_at, cents: cents(c.amount_usd) });
    }
  }

  // Store credit liability activity.
  const creditById = new Map(input.storeCredits.map((c) => [c.id, c]));
  const storeCreditActivity: StoreCreditActivity[] = [];
  for (const c of input.storeCredits) {
    storeCreditActivity.push({ date: c.issued_at, kind: isRefundLike(c.reason) ? "issued_refund" : "issued_promotional", cents: Math.max(0, c.original_amount_cents), storeCreditId: c.id, orderId: c.source_order_id });
  }
  for (const t of input.creditTxns) {
    if (!creditById.has(t.store_credit_id)) continue;
    const kind = t.transaction_type === "redeemed" ? "redeemed"
      : t.transaction_type === "restored" ? "restored"
      : t.transaction_type === "revoked" ? "revoked"
      : t.transaction_type === "expired" ? "expired"
      : t.transaction_type === "adjusted" ? "adjusted"
      : null; // issued is taken from store_credits; reserved / released are holds, not movements
    if (kind) storeCreditActivity.push({ date: t.created_at, kind, cents: Math.abs(t.amount_cents), storeCreditId: t.store_credit_id, orderId: t.order_id });
  }
  const storeCreditOutstandingCents = input.storeCredits.filter((c) => c.status === "active").reduce((s, c) => s + Math.max(0, c.remaining_amount_cents), 0);
  const storeCreditAnomalies = input.storeCredits
    .filter((c) => c.remaining_amount_cents > c.original_amount_cents)
    .map((c) => ({ storeCreditId: c.id, originalCents: c.original_amount_cents, remainingCents: c.remaining_amount_cents }));

  return {
    byOrder, cancelled, liveMonetaryRefunds, storeCreditActivity, storeCreditOutstandingCents, storeCreditAnomalies, needsReconciliation, pendingRefundSync,
    ordersWithRefundRows: ordersWithRefundRows(input.payments),
  };
}

/** Sum of dated amounts within [fromIso, toIso] (inclusive; either may be null). */
export function sumInRange(rows: { date: string; cents: number }[], from: string | null, to: string | null): number {
  return rows.filter((r) => (!from || r.date >= from) && (!to || r.date <= to)).reduce((s, r) => s + r.cents, 0);
}

export function storeCreditSummary(activity: StoreCreditActivity[], from: string | null, to: string | null) {
  const inRange = activity.filter((a) => (!from || a.date >= from) && (!to || a.date <= to));
  const sum = (k: StoreCreditActivity["kind"]) => inRange.filter((a) => a.kind === k).reduce((s, a) => s + a.cents, 0);
  return {
    issuedRefundCents: sum("issued_refund"),
    issuedPromotionalCents: sum("issued_promotional"),
    redeemedCents: sum("redeemed"),
    restoredCents: sum("restored"),
    revokedOrExpiredCents: sum("revoked") + sum("expired"),
  };
}
