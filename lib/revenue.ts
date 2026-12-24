/**
 * Canonical revenue math — the one place that decides how much of an order
 * is real, newly-collected money vs. store credit vs. gross merchandise/fee
 * value. Every surface that reports revenue (Orders admin table + detail,
 * the legacy /api/admin/accounting dashboard, Full Detailed Accounting) must
 * derive its numbers from these functions rather than re-deriving them from
 * orders.amount_total directly — that field is gross order value, not
 * revenue, the moment store credit is involved.
 *
 * Three distinct concepts, never conflated:
 *   - Gross order value   (orders.amount_total)      — merchandise + fees +
 *     insurance + shipping. What the customer's invoice says they bought.
 *   - Store credit applied (orders.store_credit_used_cents) — a payment
 *     method / previously-issued value, not new money.
 *   - New revenue / external payment collected — money actually collected
 *     through Stripe, Zelle, PayPal, cash, etc. This is what "revenue"
 *     means everywhere in accounting.
 *
 * Source-of-truth priority for "money actually collected": the
 * order_payments ledger (real recorded payments) always wins when rows
 * exist for the order. Only when no ledger rows exist at all do we fall back
 * to `grossOrderValue - storeCreditApplied` (e.g. a zero-balance order that
 * never touched Stripe, or a historical order that predates ledger writes).
 * This also means a stale/never-reduced orders.stripe_amount_cents field
 * (a known issue on a few pre-fix historical orders — see the store-credit
 * revenue audit) never distorts net revenue: the ledger overrides it.
 *
 * Cancelled AND refunded orders contribute $0 net revenue — UNLESS a refund
 * is on record and part of the payment was kept (e.g. a cancellation that
 * kept the Stripe fee and shipping). Then net revenue is what was kept:
 * money collected − money refunded. Without any recorded refund the order
 * stays at $0, so a stale "paid" ledger row on a cancelled order never shows
 * up as revenue. This keeps order pages consistent with Full Accounting cash
 * and the Sales & Tax report, which count the kept amount.
 *
 * All money in/out of these functions is integer cents. No floating-point
 * dollar arithmetic.
 */

export type OrderPaymentStatus = "pending" | "paid" | "partially_refunded" | "refunded" | "failed";
export type ClaimRefundStatus = "pending" | "succeeded" | "failed";

export interface OrderPaymentLedgerRow {
  amount_paid_usd: number;
  payment_status: OrderPaymentStatus;
  /** 'refund' marks money sent back (lib/stripe-refund-sync.ts writes these as negative rows). */
  payment_type?: string | null;
}

/** A ledger row that is money sent back: payment_type 'refund' or a negative amount. */
export const isRefundRow = (p: Pick<OrderPaymentLedgerRow, "amount_paid_usd" | "payment_type">) =>
  p.payment_type === "refund" || Number(p.amount_paid_usd) < 0;

/**
 * The one ledger rule every reader uses (lib/revenue, Full Accounting, order
 * pages). For one order's order_payments rows:
 *   - Refund rows (payment_type 'refund' or a negative amount) are money OUT
 *     at their absolute value — however they were entered (a manual Zelle
 *     refund is typed as a positive amount, a Stripe refund is stored
 *     negative) and whatever their status label, unless failed / pending.
 *   - Other rows are money IN when paid / partially_refunded. A row labelled
 *     'refunded' is money in only when refund rows exist for the order (the
 *     refunds are recorded separately). With no refund rows, 'refunded' is
 *     the older full-refund label: the money came in and went back out, and
 *     the row nets to zero.
 */
export interface LedgerCash {
  /** Money received (cents), including amounts later refunded. */
  collectedCents: number;
  /** Money sent back through the ledger (refund rows + legacy full-refund labels). */
  refundedCents: number;
  /** collected − refunded. */
  netCents: number;
  /** True when any refund is on record in the ledger. */
  hasRefund: boolean;
}

const NOT_SETTLED = new Set<string>(["failed", "pending"]);
const toCentsAbs = (v: number | string) => Math.round(Math.abs(Number(v)) * 100);

export function ledgerCash(payments: OrderPaymentLedgerRow[]): LedgerCash {
  const refundRows = payments.filter((p) => isRefundRow(p) && !NOT_SETTLED.has(p.payment_status));
  const hasRefundRows = refundRows.length > 0;
  let collected = 0;
  let legacyRefunded = 0;
  for (const p of payments) {
    if (isRefundRow(p)) continue;
    const c = Math.round(Number(p.amount_paid_usd) * 100);
    if (p.payment_status === "paid" || p.payment_status === "partially_refunded") collected += c;
    else if (p.payment_status === "refunded") {
      collected += c;
      if (!hasRefundRows) legacyRefunded += c; // older label-only full refund
    }
  }
  const refunded = refundRows.reduce((s, p) => s + toCentsAbs(p.amount_paid_usd), 0) + legacyRefunded;
  return { collectedCents: collected, refundedCents: refunded, netCents: collected - refunded, hasRefund: hasRefundRows || legacyRefunded > 0 };
}

/**
 * Signed cash movement of one ledger row for date-bucketed reports (Full
 * Accounting), following ledgerCash(): refund rows are −|amount|; a
 * 'refunded'-labelled payment counts only if its order has refund rows.
 * Returns 0 for rows that don't move money.
 */
export function ledgerRowCashCents(p: OrderPaymentLedgerRow, orderHasRefundRows: boolean): number {
  if (NOT_SETTLED.has(p.payment_status)) return 0;
  if (isRefundRow(p)) return -toCentsAbs(p.amount_paid_usd);
  if (p.payment_status === "paid" || p.payment_status === "partially_refunded") return Math.round(Number(p.amount_paid_usd) * 100);
  if (p.payment_status === "refunded" && orderHasRefundRows) return Math.round(Number(p.amount_paid_usd) * 100);
  return 0;
}

/**
 * Same rule as ledgerRowCashCents for net_received_usd (cash after the
 * processor fee). A refund row's net is −|amount|: refunds carry no fee here,
 * and a manually typed refund may have a positive net_received_usd.
 */
export function ledgerRowNetCents(p: OrderPaymentLedgerRow & { net_received_usd?: number | string | null; payment_fee_usd?: number | string | null }, orderHasRefundRows: boolean): number {
  if (NOT_SETTLED.has(p.payment_status)) return 0;
  if (isRefundRow(p)) return -toCentsAbs(p.amount_paid_usd);
  const counts = p.payment_status === "paid" || p.payment_status === "partially_refunded" || (p.payment_status === "refunded" && orderHasRefundRows);
  if (counts) return Math.round(Number(p.net_received_usd ?? 0) * 100);
  // Older full-refund label: the payment came in and went back out, but the
  // processor kept its fee (Stripe doesn't return fees on refunds).
  if (p.payment_status === "refunded") return -Math.round(Number(p.payment_fee_usd ?? 0) * 100);
  return 0;
}

/**
 * Actual processing fee of one ledger row (what Stripe charged the business,
 * not the transaction fee charged to the customer). Counted on every settled
 * payment row, refunded ones included: Stripe keeps its fee when a payment is
 * refunded. Refund rows carry none.
 */
export function ledgerRowFeeCents(p: OrderPaymentLedgerRow & { payment_fee_usd?: number | string | null }, _orderHasRefundRows?: boolean): number {
  if (NOT_SETTLED.has(p.payment_status) || isRefundRow(p)) return 0;
  const counts = p.payment_status === "paid" || p.payment_status === "partially_refunded" || p.payment_status === "refunded";
  return counts ? Math.round(Number(p.payment_fee_usd ?? 0) * 100) : 0;
}

export interface LedgerOrderTotals {
  /** Cash received before refunds (cents). */
  collectedCents: number;
  /** Cash sent back through the ledger (cents). */
  refundedCents: number;
  /** Processor fees on money received (cents). */
  feeCents: number;
  /** Net cash after fees and refunds (cents). */
  netReceivedCents: number;
  providers: string[];
}

/**
 * Per-order ledger totals for one complete set of rows per order (every row
 * of each order must be present — refund detection is per order).
 */
export function ledgerTotalsByOrder(
  rows: (OrderPaymentLedgerRow & { order_id: string | null; payment_fee_usd?: number | string | null; net_received_usd?: number | string | null; payment_provider?: string | null })[]
): Map<string, LedgerOrderTotals> {
  const withRefunds = ordersWithRefundRows(rows);
  const m = new Map<string, LedgerOrderTotals>();
  for (const r of rows) {
    if (!r.order_id) continue;
    const t = m.get(r.order_id) ?? { collectedCents: 0, refundedCents: 0, feeCents: 0, netReceivedCents: 0, providers: [] };
    const has = withRefunds.has(r.order_id);
    const cash = ledgerRowCashCents(r, has);
    if (cash < 0) t.refundedCents -= cash;
    else if (cash > 0) t.collectedCents += cash;
    else if (!NOT_SETTLED.has(r.payment_status) && !isRefundRow(r) && r.payment_status === "refunded") {
      // older full-refund label: received, then sent back
      const c = Math.round(Number(r.amount_paid_usd) * 100);
      t.collectedCents += c;
      t.refundedCents += c;
    }
    t.feeCents += ledgerRowFeeCents(r, has);
    t.netReceivedCents += ledgerRowNetCents(r, has);
    if (r.payment_provider && !NOT_SETTLED.has(r.payment_status) && !t.providers.includes(r.payment_provider)) t.providers.push(r.payment_provider);
    m.set(r.order_id, t);
  }
  return m;
}

/** Order ids (from a flat row list) that have at least one settled refund row. */
export function ordersWithRefundRows(rows: (OrderPaymentLedgerRow & { order_id: string | null })[]): Set<string> {
  const ids = new Set<string>();
  for (const r of rows) if (r.order_id && isRefundRow(r) && !NOT_SETTLED.has(r.payment_status)) ids.add(r.order_id);
  return ids;
}

export interface ClaimRefundLedgerRow {
  amount_usd: number;
  status: ClaimRefundStatus;
}

export interface OrderRevenueInput {
  /** orders.amount_total — gross order value in cents. */
  amountTotalCents: number | null;
  /** orders.store_credit_used_cents (store credit REDEEMED on this order). */
  storeCreditUsedCents: number | null;
  /** orders.order_status — 'order_cancelled' / 'order_refunded' count only what was kept. */
  orderStatus: string | null;
}

/** Non-cash and outside-ledger context for one order (all optional). */
export interface OrderRevenueContext {
  /**
   * Store credit given back for this order: refund-like credits issued with
   * source_order_id = this order (storeCreditRefundCentsFor) plus credit
   * restored to the customer after this order was cancelled.
   */
  storeCreditRefundCents?: number;
  /** Stripe's own record (synced balance transactions), used only to explain / flag. */
  stripe?: { chargedCents: number; refundedCents: number } | null;
}

export type RevenueReconciliation =
  /** Cancelled with money in, and no refund, store credit or kept-amount record explains it. */
  | { code: "cancelled_payment_unexplained"; cents: number }
  /** The ledger's refunds differ from Stripe's by `cents` — run "Sync refunds from Stripe". */
  | { code: "refund_sync_needed"; cents: number };

export interface OrderRevenueBreakdown {
  /** Full merchandise + fees + insurance + shipping value — what the order is "worth". */
  grossOrderValueCents: number;
  /** Store credit redeemed to pay for this order — sales, but never new cash. */
  storeCreditAppliedCents: number;
  /**
   * External payment collected net of ledger refunds (Stripe/Zelle/PayPal/
   * cash), before claims-workflow cash refunds. From the order_payments
   * ledger when rows exist, else the fallback formula.
   */
  externalCollectedCents: number;
  /** Successful claims-workflow cash refunds against this order (claim_refunds). */
  refundedCents: number;
  /** Cash received, including amounts later refunded. */
  cashCollectedCents: number;
  /** All money sent back: ledger refunds + claims cash refunds. */
  monetaryRefundCents: number;
  /** Store credit given back for this order (reduces sales, not cash). */
  storeCreditRefundCents: number;
  /** Cash the business kept: cash collected − monetary refunds. Store credit refunds don't reduce it. */
  netCashCents: number;
  /**
   * Operational net sales: order value − monetary refunds − store credit
   * refunds. Cancelled orders count only what was kept. Null when a
   * cancelled order's payment is unexplained (see reconciliation).
   */
  netSalesCents: number | null;
  /**
   * "New revenue" shown on order pages (kept for existing callers): net
   * external cash for live orders; for cancelled / refunded orders, the
   * amount kept as sales (0 when unexplained, with a reconciliation flag).
   */
  netRevenueCents: number;
  /** True if order_payments rows were found and used as the source of truth (vs. the gross−storeCredit fallback). */
  usedLedger: boolean;
  reconciliation: RevenueReconciliation | null;
}

const CANCELLED_ORDER_STATUS = "order_cancelled";
const REFUNDED_ORDER_STATUS = "order_refunded";
const ZERO_REVENUE_ORDER_STATUSES = new Set<string>([CANCELLED_ORDER_STATUS, REFUNDED_ORDER_STATUS]);

/** Net cash of one order's order_payments ledger (ledgerCash rule). */
export function sumLedgerPaymentsCents(payments: OrderPaymentLedgerRow[]): number {
  return ledgerCash(payments).netCents;
}

/** Sums successful claims-workflow cash refunds for one order. */
export function sumSucceededClaimRefundsCents(refunds: ClaimRefundLedgerRow[]): number {
  return refunds
    .filter((r) => r.status === "succeeded")
    .reduce((sum, r) => sum + Math.round(Number(r.amount_usd) * 100), 0);
}

/**
 * The canonical per-order revenue breakdown. Pure function — no I/O. Callers
 * fetch `payments` (order_payments rows for this order), `claimRefunds`
 * (claim_refunds rows) and optionally store-credit / Stripe context.
 */
export function computeOrderRevenue(
  order: OrderRevenueInput,
  payments: OrderPaymentLedgerRow[] = [],
  claimRefunds: ClaimRefundLedgerRow[] = [],
  ctx: OrderRevenueContext = {}
): OrderRevenueBreakdown {
  const grossOrderValueCents = Math.max(0, order.amountTotalCents ?? 0);
  const storeCreditAppliedCents = Math.max(0, order.storeCreditUsedCents ?? 0);
  const isCancelled = ZERO_REVENUE_ORDER_STATUSES.has(order.orderStatus ?? "");
  const storeCreditRefundCents = Math.max(0, ctx.storeCreditRefundCents ?? 0);

  const usedLedger = payments.length > 0;
  const ledger = ledgerCash(payments);
  const stripe = ctx.stripe ?? null;
  const refundedCents = sumSucceededClaimRefundsCents(claimRefunds);
  const hasRefundRows = payments.some((p) => isRefundRow(p) && !NOT_SETTLED.has(p.payment_status));

  // Cash in: the ledger when it has rows; otherwise Stripe's own charge
  // record; otherwise (live orders only) the gross − store credit fallback.
  const fallbackCash = isCancelled ? 0 : Math.max(0, grossOrderValueCents - storeCreditAppliedCents);
  const cashCollectedCents = usedLedger ? ledger.collectedCents : stripe ? stripe.chargedCents : fallbackCash;
  const externalCollectedCents = Math.max(0, usedLedger ? ledger.netCents : fallbackCash);

  // Money sent back. Ledger refund rows are exact. When the ledger has no
  // refund rows (only the older 'refunded' label, or nothing) and Stripe's
  // record shows refunds, Stripe's amount is used: the label doesn't say how
  // much was refunded (#BBJ-1419 kept $5.96 although its row says
  // 'refunded'). Claims cash refunds go through Stripe too, so with Stripe as
  // the source they're already in its total.
  const stripeRefunded = stripe?.refundedCents ?? 0;
  const useStripeAmount = !!stripe && !hasRefundRows && stripeRefunded > 0;
  const monetaryRefundCents = useStripeAmount
    ? Math.max(stripeRefunded, refundedCents)
    : (usedLedger ? ledger.refundedCents : 0) + refundedCents;
  const netCashCents = Math.max(0, cashCollectedCents - monetaryRefundCents);

  // The ledger and Stripe disagree on what was refunded: the date-bucketed
  // ledger reports (Full Accounting) are off until "Sync refunds from
  // Stripe" records the refunds. Only where the ledger counts cash.
  let reconciliation: RevenueReconciliation | null = null;
  if (stripe && usedLedger) {
    const diff = Math.abs(stripeRefunded - ledger.refundedCents);
    if (diff > 1) reconciliation = { code: "refund_sync_needed", cents: diff };
  }

  let netSalesCents: number | null;
  let netRevenueCents: number;
  if (!isCancelled) {
    netSalesCents = Math.max(0, grossOrderValueCents - monetaryRefundCents - storeCreditRefundCents);
    netRevenueCents = Math.max(0, externalCollectedCents - refundedCents);
  } else {
    const paidIn = cashCollectedCents + storeCreditAppliedCents;
    if (paidIn <= 0) {
      netSalesCents = 0; // never paid — not a sale
    } else if (monetaryRefundCents > 0 || storeCreditRefundCents > 0) {
      netSalesCents = Math.max(0, paidIn - monetaryRefundCents - storeCreditRefundCents);
    } else {
      netSalesCents = null;
      reconciliation = { code: "cancelled_payment_unexplained", cents: paidIn };
    }
    netRevenueCents = netSalesCents ?? 0;
  }

  return {
    grossOrderValueCents,
    storeCreditAppliedCents,
    externalCollectedCents,
    refundedCents,
    cashCollectedCents,
    monetaryRefundCents,
    storeCreditRefundCents,
    netCashCents,
    netSalesCents,
    netRevenueCents,
    usedLedger,
    reconciliation,
  };
}

/**
 * Store credit given back for each order: refund-like credits issued against
 * it (by source_order_id) plus 'restored' transactions on it (credit used on
 * the order returned to the customer). Promotional credits (goodwill,
 * loyalty, price adjustment, other) are not refunds of an order.
 */
export function storeCreditRefundCentsByOrder(
  credits: { source_order_id: string | null; reason: string; original_amount_cents: number }[],
  restoredTxns: { order_id: string | null; transaction_type: string; amount_cents: number }[] = []
): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of credits) {
    if (!c.source_order_id || !REFUND_LIKE_STORE_CREDIT_REASONS.has(c.reason as StoreCreditReasonForRevenue)) continue;
    m.set(c.source_order_id, (m.get(c.source_order_id) ?? 0) + Math.max(0, c.original_amount_cents));
  }
  for (const t of restoredTxns) {
    if (t.transaction_type !== "restored" || !t.order_id) continue;
    m.set(t.order_id, (m.get(t.order_id) ?? 0) + Math.abs(t.amount_cents));
  }
  return m;
}

// ── Batch helpers — group flat ledger query results by order_id ────────────

export function groupPaymentsByOrder<T extends OrderPaymentLedgerRow & { order_id: string | null }>(
  rows: T[]
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.order_id) continue;
    const list = map.get(row.order_id);
    if (list) list.push(row);
    else map.set(row.order_id, [row]);
  }
  return map;
}

export function groupClaimRefundsByOrder<T extends ClaimRefundLedgerRow & { order_id: string | null }>(
  rows: T[]
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.order_id) continue;
    const list = map.get(row.order_id);
    if (list) list.push(row);
    else map.set(row.order_id, [row]);
  }
  return map;
}

// ── Item revenue — merchandise-value supersession ───────────────────────────
//
// A store credit issued against a source order for a refund-like reason
// (damage, loss, cancellation, a Claims resolution) represents merchandise
// that's no longer the customer's — either it was never delivered, or it's
// coming back. Once any of that credit has actually been redeemed on a
// replacement order, the source order's own merchandise value must stop
// counting toward net Item Revenue — otherwise the same sale is counted
// once as the original item and again as the replacement item.
//
// Until redemption starts, nothing has actually superseded the source
// order's sale yet (the credit might never be used), so its item revenue
// stays intact — matching orders.amount_total staying intact for the same
// reason.

export type StoreCreditReasonForRevenue =
  | "goodwill_resolution" | "canceled_order" | "damaged_lost_package"
  | "return" | "price_adjustment" | "loyalty_vip" | "other"
  | "claim_resolution" | "exchange_credit";

/** Reasons that represent a refund-equivalent against a specific prior order (mirrors migration_124's refundCreditsQuery). */
export const REFUND_LIKE_STORE_CREDIT_REASONS: ReadonlySet<StoreCreditReasonForRevenue> = new Set([
  "canceled_order", "damaged_lost_package", "return", "claim_resolution", "exchange_credit",
]);

export interface SourceLinkedCreditRow {
  source_order_id: string | null;
  reason: string;
  original_amount_cents: number;
  remaining_amount_cents: number;
}

/**
 * Returns the set of order ids whose own merchandise value should be
 * excluded from net Item Revenue because a refund-like store credit issued
 * against them has started being redeemed elsewhere.
 */
export function getSupersededSourceOrderIds(credits: SourceLinkedCreditRow[]): Set<string> {
  const ids = new Set<string>();
  for (const c of credits) {
    if (!c.source_order_id) continue;
    if (!REFUND_LIKE_STORE_CREDIT_REASONS.has(c.reason as StoreCreditReasonForRevenue)) continue;
    const redeemedCents = c.original_amount_cents - c.remaining_amount_cents;
    if (redeemedCents > 0) ids.add(c.source_order_id);
  }
  return ids;
}
