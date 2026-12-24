/**
 * Customer-facing order presentation — pure, unit-tested.
 *
 * Everything here reads STORED order values only (order_items.price_usd,
 * orders.discount_amount_cents, fee_breakdown, store_credit_used_cents,
 * amount_total, claim refunds). Nothing reads a product's current price, so
 * a piece sold at $1,000 and since relisted at $1,090 always shows $1,000.
 *
 * The internal status vocabulary (order_status / status / capture_status) is
 * mapped to customer wording without changing what any status means.
 */

export type OrderStatusInput = {
  order_status: string | null;
  status: string | null;          // legacy payment flag: paid | unpaid | refunded
  capture_status: string | null;  // manual-capture lifecycle; NULL for legacy auto-capture
  cancellation_reason?: string | null;
};

export type Tone = "neutral" | "progress" | "success" | "warning" | "muted";

export type CustomerStatus = { label: string; tone: Tone; detail?: string };

const FULFILMENT_LABEL: Record<string, CustomerStatus> = {
  order_created: { label: "Pending", tone: "neutral", detail: "We've received your order and will confirm it shortly." },
  awaiting_vendor_confirmation: { label: "Sourcing", tone: "progress", detail: "We're confirming your piece with our partner. You won't be charged unless it's available." },
  order_confirmed: { label: "Confirmed", tone: "progress" },
  in_production: { label: "Being crafted", tone: "progress" },
  polishing: { label: "Being finished", tone: "progress" },
  quality_control: { label: "Quality inspection", tone: "progress" },
  certifying: { label: "Certification", tone: "progress" },
  inbound_shipping: { label: "Arriving at our studio", tone: "progress" },
  outbound_shipping: { label: "Shipped", tone: "progress" },
  delivered: { label: "Delivered", tone: "success" },
};

function isFullyRefunded(o: OrderStatusInput): boolean {
  return o.order_status === "order_refunded" || o.status === "refunded" || o.capture_status === "refunded";
}

function authorizationEnded(o: OrderStatusInput): boolean {
  return o.capture_status === "authorization_canceled" || o.capture_status === "authorization_expired";
}

function paymentFailed(o: OrderStatusInput): boolean {
  return o.capture_status === "payment_failed" || o.capture_status === "capture_failed";
}

export function customerOrderStatus(o: OrderStatusInput): CustomerStatus {
  if (isFullyRefunded(o)) return { label: "Refunded", tone: "muted" };
  if (o.order_status === "order_cancelled" || authorizationEnded(o)) {
    const detail =
      o.cancellation_reason === "piece_unavailable"
        ? "This piece turned out to be unavailable. Any authorization was released — you were not charged for it."
        : o.cancellation_reason === "customer_cancelled"
          ? "This order was cancelled at your request."
          : undefined;
    return { label: "Cancelled", tone: "muted", detail };
  }
  if (paymentFailed(o)) return { label: "Payment issue", tone: "warning", detail: "Please contact us about this order." };
  const base = FULFILMENT_LABEL[o.order_status ?? ""] ?? { label: "In progress", tone: "progress" as Tone };
  if (o.capture_status === "partially_refunded") return { ...base, label: `${base.label} · Partially refunded` };
  return base;
}

/** Payment wording. Authorization is never described as payment. */
export function customerPaymentStatus(o: OrderStatusInput): string {
  switch (o.capture_status) {
    case "authorization_pending":
    case "authorized":
      return "Authorized — not yet charged";
    case "captured":
      return "Paid";
    case "partially_refunded":
      return "Paid · partially refunded";
    case "refunded":
      return "Refunded";
    case "authorization_canceled":
    case "authorization_expired":
      return "Authorization released — not charged";
    case "payment_failed":
    case "capture_failed":
      return "Payment not completed";
  }
  if (o.status === "paid") return "Paid";
  if (o.status === "refunded") return "Refunded";
  if (o.status === "unpaid") return "Awaiting payment";
  return "—";
}

// ── Collection eligibility ───────────────────────────────────────────────────

export type Ownership = "owned" | "pending" | "excluded";

/**
 * Whether an order line belongs in "My Jade Collection".
 *   excluded — cancelled, fully refunded, authorization released/expired,
 *              payment failed, or this line was physically returned
 *              (return inspected = received back).
 *   pending  — merely authorized / awaiting confirmation / unpaid: never
 *              presented as owned.
 *   owned    — paid (captured or legacy paid). A partial refund does not
 *              remove a piece the customer kept.
 */
export function collectionOwnership(o: OrderStatusInput, lineReturned: boolean): Ownership {
  if (lineReturned) return "excluded";
  if (isFullyRefunded(o) || o.order_status === "order_cancelled" || authorizationEnded(o) || paymentFailed(o)) return "excluded";
  if (o.capture_status === "authorized" || o.capture_status === "authorization_pending") return "pending";
  if (o.order_status === "order_created" || o.order_status === "awaiting_vendor_confirmation") return "pending";
  if (o.capture_status == null && o.status !== "paid") return "pending";
  return "owned";
}

// ── Money ────────────────────────────────────────────────────────────────────

export type OrderMoneyInput = {
  amount_total: number | null;                // cents, gross order value
  discount_amount_cents: number | null;
  discount_source: string | null;
  store_credit_used_cents: number | null;
  sourcing_credit_applied?: number | null;    // cents
  reservation_deposit_credit_cents?: number | null;
  fee_breakdown: Record<string, unknown> | null; // dollars, display-only (webhook-written)
  authorized_amount?: number | null;          // cents
  captured_amount?: number | null;            // cents
  stripe_amount_cents?: number | null;        // cents actually sent to Stripe (net of store credit / deposit)
  capture_status: string | null;
};

export type OrderLineMoney = { price_usd: number | string | null; quantity: number | null };

export type MoneyLine = { key: string; label: string; cents: number; kind: "charge" | "credit" | "info" };

function dollarsToCents(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function lineTotalCents(line: OrderLineMoney): number {
  return dollarsToCents(line.price_usd) * Math.max(1, line.quantity ?? 1);
}

const DISCOUNT_LABEL: Record<string, string> = {
  welcome: "Welcome offer",
  referral: "Referral discount",
  campaign: "Promotion",
  store_credit: "Rewards credit",
};

/**
 * The customer's receipt, from stored values. Lines with no recorded value
 * are omitted rather than estimated. `total` is always orders.amount_total.
 */
export function orderMoneyBreakdown(order: OrderMoneyInput, lines: OrderLineMoney[], succeededRefundCents: number) {
  const merchandise = lines.reduce((s, l) => s + lineTotalCents(l), 0);
  const fb = order.fee_breakdown ?? {};
  const out: MoneyLine[] = [{ key: "merchandise", label: "Pieces", cents: merchandise, kind: "charge" }];

  const discount = order.discount_amount_cents ?? 0;
  if (discount > 0) {
    out.push({ key: "discount", label: DISCOUNT_LABEL[order.discount_source ?? ""] ?? "Discount", cents: -discount, kind: "credit" });
  }
  const shipping = dollarsToCents(fb.shipping);
  if (shipping > 0) out.push({ key: "shipping", label: typeof fb.shipping_method === "string" ? `Shipping (${fb.shipping_method})` : "Shipping", cents: shipping, kind: "charge" });
  const insurance = dollarsToCents(fb.insurance);
  if (insurance > 0) out.push({ key: "insurance", label: "Shipping insurance", cents: insurance, kind: "charge" });
  const fee = dollarsToCents(fb.paypal) + dollarsToCents(fb.bnpl);
  if (fee > 0) out.push({ key: "fee", label: "Processing fee", cents: fee, kind: "charge" });
  const tax = dollarsToCents(fb.tax);
  if (tax > 0) out.push({ key: "tax", label: "Sales tax", cents: tax, kind: "charge" });

  const total = order.amount_total ?? 0;

  const tenders: MoneyLine[] = [];
  if ((order.store_credit_used_cents ?? 0) > 0) tenders.push({ key: "store_credit", label: "Paid with store credit", cents: -(order.store_credit_used_cents ?? 0), kind: "credit" });
  // Shown for information only: whether it is inside amount_total differs by
  // flow, so it is never subtracted to derive what was charged.
  const sourcingCredit = (order.sourcing_credit_applied ?? 0) > 0
    ? { key: "sourcing_credit", label: "Sourcing deposit applied", cents: -(order.sourcing_credit_applied ?? 0), kind: "info" as const }
    : null;
  if ((order.reservation_deposit_credit_cents ?? 0) > 0) tenders.push({ key: "deposit", label: "Reservation deposit applied", cents: -(order.reservation_deposit_credit_cents ?? 0), kind: "credit" });

  if (sourcingCredit) tenders.push(sourcingCredit);

  let chargedLabel = "Charged at checkout";
  let chargedCents: number | null = null;
  if (order.capture_status === "authorized" || order.capture_status === "authorization_pending") {
    chargedLabel = "Authorized (not yet charged)";
    chargedCents = order.authorized_amount ?? null;
  } else if (order.capture_status === "authorization_canceled" || order.capture_status === "authorization_expired") {
    chargedLabel = "Charged";
    chargedCents = 0;
  } else if (order.captured_amount != null) {
    chargedCents = order.captured_amount;
  } else if (order.stripe_amount_cents != null) {
    chargedCents = order.stripe_amount_cents;
  } else {
    // Same fallback as lib/revenue.ts: gross value minus non-cash tenders.
    const nonCash = tenders.filter((t) => t.kind === "credit").reduce((s, t) => s - t.cents, 0);
    chargedCents = Math.max(0, total - nonCash);
  }

  return {
    lines: out,
    totalCents: total,
    tenders,
    charged: { label: chargedLabel, cents: chargedCents },
    refundedCents: succeededRefundCents,
  };
}

export function formatUsd(cents: number): string {
  const sign = cents < 0 ? "−" : "";
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
