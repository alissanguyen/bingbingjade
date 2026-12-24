/**
 * Stripe refund → order_payments ledger sync.
 *
 * Ledger model (one model everywhere, so no report subtracts a refund twice):
 *   - The original Stripe payment row keeps the GROSS charge:
 *       amount_paid_usd = charged, net_received_usd = charged − Stripe fee.
 *     Its payment_status says whether it was refunded:
 *       paid → partially_refunded → refunded (fully).
 *   - Every Stripe refund is its own NEGATIVE row (payment_type 'refund'),
 *     dated on the refund date, keyed by the refund id (re_…) so a replayed
 *     webhook or a re-run sync can never record it twice.
 *   - Refund rows always stay 'paid' (a settled outflow). Readers apply the
 *     shared rule in lib/revenue.ts (ledgerCash / ledgerRowCashCents): refund
 *     rows are money out at |amount|, and an original row labelled
 *     'refunded' still counts as money in because its refunds are recorded,
 *     so a full refund nets to zero exactly once.
 *   - Refunds issued by the Claims workflow are NOT written here: they live
 *     in claim_refunds, which lib/revenue.ts subtracts separately.
 *
 * Why this exists: the webhook used to read charge.refunds from the
 * charge.refunded event, but Stripe no longer includes that list in Charge
 * objects (API 2022-11-15+), so partial refunds were never recorded and
 * order revenue stayed overstated. Refunds are now listed from the API.
 */

import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";

export interface StripeRefundLite {
  id: string;
  amount: number; // cents
  status: string | null;
  created: number; // unix seconds
  currency: string | null;
  reason: string | null;
  metadata: Record<string, string> | null;
}

export interface LedgerRowLite {
  id: string;
  payment_type: string | null;
  provider_transaction_id: string | null;
  payment_status: string;
  amount_paid_usd: number | string | null;
  payment_fee_usd: number | string | null;
  net_received_usd: number | string | null;
}

export interface RefundLedgerPlan {
  /** Sum of all succeeded refunds on the charge (claims included), cents. */
  refundedCents: number;
  fullyRefunded: boolean;
  /** Negative refund rows to insert (claims refunds excluded). */
  inserts: { refund: StripeRefundLite }[];
  /** Status / net corrections for existing rows. */
  updates: { id: string; payment_status?: string; net_received_usd?: number }[];
  /**
   * Set when nothing was recorded on purpose. "no_original_payment" — the
   * ledger has no row for the payment itself, so a refund row alone would
   * read as money going out that never came in; reports read such orders
   * from Stripe's own records instead.
   */
  skipped?: "no_original_payment";
}

const cents = (v: number | string | null | undefined) => (v == null || v === "" ? 0 : Math.round(Number(v) * 100));
const LIVE_OR_REFUNDED = new Set(["paid", "partially_refunded", "refunded"]);

/** Pure: decide what the ledger should look like for one Stripe payment. */
export function planRefundLedger(input: {
  paymentIntentId: string;
  chargedCents: number;
  refunds: StripeRefundLite[];
  claimRefundIds: Set<string>;
  rows: LedgerRowLite[];
}): RefundLedgerPlan {
  // Nothing was captured (an authorization hold released, or never
  // captured): there is no money to refund, so record nothing — releasing a
  // hold can mark the charge "refunded" without any money having moved.
  if (input.chargedCents <= 0) return { refundedCents: 0, fullyRefunded: false, inserts: [], updates: [] };

  // De-duplicate by refund id: a repeated id (overlapping pages, a retried
  // webhook) must never be counted or inserted twice. The database's unique
  // index on (payment_provider, provider_transaction_id) is the backstop.
  const seen = new Set<string>();
  const succeeded = input.refunds.filter((r) => r.status === "succeeded" && !seen.has(r.id) && (seen.add(r.id), true));
  const refundedCents = succeeded.reduce((s, r) => s + r.amount, 0);
  const fullyRefunded = input.chargedCents > 0 && refundedCents >= input.chargedCents;
  const isClaim = (r: StripeRefundLite) => input.claimRefundIds.has(r.id) || r.metadata?.source === "claim";

  const refundRowIds = new Set(input.rows.filter((r) => r.payment_type === "refund").map((r) => r.provider_transaction_id));
  const inserts = succeeded.filter((r) => !isClaim(r) && !refundRowIds.has(r.id)).map((refund) => ({ refund }));

  const updates: RefundLedgerPlan["updates"] = [];
  // Original payment row(s) for this payment intent. Fall back to the order's
  // other Stripe rows only when none carries the payment intent id.
  const byPi = input.rows.filter((r) => r.payment_type !== "refund" && r.provider_transaction_id === input.paymentIntentId);
  const originals = byPi.length ? byPi : input.rows.filter((r) => r.payment_type !== "refund" && r.payment_type !== "order_backfill" && cents(r.amount_paid_usd) > 0);
  if (!originals.some((r) => LIVE_OR_REFUNDED.has(r.payment_status))) {
    return { refundedCents, fullyRefunded, inserts: [], updates: [], skipped: "no_original_payment" };
  }
  const originalStatus = fullyRefunded ? "refunded" : refundedCents > 0 ? "partially_refunded" : "paid";
  for (const r of originals) {
    if (!LIVE_OR_REFUNDED.has(r.payment_status)) continue; // never touch failed / pending rows
    const u: RefundLedgerPlan["updates"][number] = { id: r.id };
    if (r.payment_status !== originalStatus) u.payment_status = originalStatus;
    // Older Full Accounting syncs subtracted refunds from net_received on the
    // original row; refunds now have their own rows, so restore gross net.
    const grossNet = (cents(r.amount_paid_usd) - cents(r.payment_fee_usd)) / 100;
    if (cents(r.net_received_usd) !== Math.round(grossNet * 100)) u.net_received_usd = grossNet;
    if (u.payment_status !== undefined || u.net_received_usd !== undefined) updates.push(u);
  }
  // Earlier versions of this sync labelled refund rows 'refunded' on a full
  // refund; normalize them back to 'paid' (a settled outflow).
  const refundIds = new Set(succeeded.map((r) => r.id));
  for (const r of input.rows) {
    if (r.payment_type !== "refund" || !r.provider_transaction_id || !refundIds.has(r.provider_transaction_id)) continue;
    if (r.payment_status === "refunded") updates.push({ id: r.id, payment_status: "paid" });
  }
  // A refund that later failed or was canceled on Stripe's side (e.g. the
  // card was closed) never left the account: mark its row failed, which every
  // ledger reader ignores. The money stays counted on the original row.
  const notSent = new Set(input.refunds.filter((r) => r.status === "failed" || r.status === "canceled").map((r) => r.id));
  for (const r of input.rows) {
    if (r.payment_type === "refund" && r.provider_transaction_id && notSent.has(r.provider_transaction_id) && !refundIds.has(r.provider_transaction_id) && r.payment_status !== "failed") {
      updates.push({ id: r.id, payment_status: "failed" });
    }
  }
  return { refundedCents, fullyRefunded, inserts, updates };
}

export interface RefundSyncResult {
  orderId: string | null;
  orderNumber: string | null;
  refundedCents: number;
  fullyRefunded: boolean;
  recorded: number;
  updated: number;
  skipped?: RefundLedgerPlan["skipped"];
}

/**
 * Bring one order's ledger in line with Stripe's refunds for a payment
 * intent. Idempotent; safe to call from the webhook, a sync job or a button.
 */
export async function syncStripeRefundsForPaymentIntent(paymentIntentId: string): Promise<RefundSyncResult> {
  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, order_number")
    .eq("stripe_payment_intent_id", paymentIntentId)
    .maybeSingle();
  const base = { orderId: order?.id ?? null, orderNumber: order?.order_number ?? null };
  if (!order) return { ...base, refundedCents: 0, fullyRefunded: false, recorded: 0, updated: 0 };

  const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
  const refunds: StripeRefundLite[] = [];
  for await (const r of stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 })) {
    refunds.push({ id: r.id, amount: r.amount, status: r.status, created: r.created, currency: r.currency, reason: r.reason, metadata: (r.metadata ?? null) as Record<string, string> | null });
  }

  const [{ data: rows, error: rowsErr }, { data: claimRows }] = await Promise.all([
    supabaseAdmin
      .from("order_payments")
      .select("id, payment_type, provider_transaction_id, payment_status, amount_paid_usd, payment_fee_usd, net_received_usd")
      .eq("order_id", order.id)
      .eq("payment_provider", "stripe"),
    supabaseAdmin.from("claim_refunds").select("stripe_refund_id").eq("order_id", order.id).not("stripe_refund_id", "is", null),
  ]);
  if (rowsErr) throw new Error(`order_payments: ${rowsErr.message}`);

  const plan = planRefundLedger({
    paymentIntentId,
    chargedCents: pi.amount_received ?? 0,
    refunds,
    claimRefundIds: new Set((claimRows ?? []).map((c) => c.stripe_refund_id as string)),
    rows: (rows ?? []) as LedgerRowLite[],
  });

  let recorded = 0;
  for (const { refund } of plan.inserts) {
    const usd = refund.amount / 100;
    const { error } = await supabaseAdmin.from("order_payments").insert({
      order_id: order.id,
      bbj_order_code: order.order_number,
      payment_provider: "stripe",
      payment_type: "refund",
      provider_transaction_id: refund.id,
      amount_paid_usd: -usd,
      currency: (refund.currency ?? "usd").toUpperCase(),
      payment_fee_usd: 0,
      net_received_usd: -usd,
      payment_date: new Date(refund.created * 1000).toISOString(),
      payment_status: "paid",
      notes: `Stripe refund ${refund.id}${refund.reason ? ` (${refund.reason})` : ""}`,
    });
    // A concurrent call may have inserted it first; anything else is real.
    if (error && !/duplicate|unique/i.test(error.message)) throw new Error(`refund row ${refund.id}: ${error.message}`);
    if (!error) recorded++;
  }
  for (const u of plan.updates) {
    const { id, ...patch } = u;
    const { error } = await supabaseAdmin.from("order_payments").update(patch).eq("id", id);
    if (error) throw new Error(`order_payments ${id}: ${error.message}`);
  }
  return { ...base, refundedCents: plan.refundedCents, fullyRefunded: plan.fullyRefunded, recorded, updated: plan.updates.length, skipped: plan.skipped };
}

/** Payment intent id carried by a Stripe object field (string or expanded). */
export function paymentIntentIdOf(v: string | Stripe.PaymentIntent | null | undefined): string | null {
  return typeof v === "string" ? v : v?.id ?? null;
}
