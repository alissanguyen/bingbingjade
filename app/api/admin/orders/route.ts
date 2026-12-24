import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getSessionUser, isApproved, approvedCreatedBy, SessionUser } from "@/lib/approved-auth";
import {
  computeOrderRevenue,
  groupPaymentsByOrder,
  groupClaimRefundsByOrder,
  type OrderPaymentLedgerRow,
  type ClaimRefundLedgerRow,
} from "@/lib/revenue";

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const page = Math.max(1, parseInt(searchParams.get("page") ?? "1"));
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") ?? "50")));
  const status = searchParams.get("status") ?? "";
  const search = (searchParams.get("search") ?? "").trim();
  const fulfillment = searchParams.get("fulfillment") ?? "";
  const from = (page - 1) * limit;

  const validFulfillment = fulfillment === "available_now" || fulfillment === "sourced_for_you"
    ? fulfillment : "";

  const selectFields = `id, order_number, customer_name, customer_email, customer_phone_snapshot,
     amount_total, currency, status, order_status, source, created_at, notes,
     store_credit_used_cents,
     order_items(id, price_usd, quantity)${validFulfillment ? ", shipments!inner(fulfillment_type)" : ""}`;

  let query = supabaseAdmin
    .from("orders")
    .select(selectFields, { count: "exact" })
    .order("order_number", { ascending: false, nullsFirst: false })
    .range(from, from + limit - 1);

  // Approved users see only their own orders
  if (isApproved(session)) {
    query = query.eq("created_by", approvedCreatedBy((session as Extract<SessionUser, { type: "approved" }>).user.id));
  }

  if (status) query = query.eq("order_status", status);
  if (validFulfillment) query = query.eq("shipments.fulfillment_type", validFulfillment);

  if (search) {
    query = query.or(
      `order_number.ilike.%${search}%,customer_name.ilike.%${search}%,customer_email.ilike.%${search}%`
    );
  }

  const { data, error, count } = await query;

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  type RawOrder = {
    id: string;
    amount_total: number | null;
    order_status: string | null;
    store_credit_used_cents: number | null;
    order_items: { id: string; price_usd: number; quantity: number }[];
    [key: string]: unknown;
  };
  const rawOrders = (data ?? []) as unknown as RawOrder[];

  // Ledger for the orders on this page: needed for store-credit orders (new
  // payment) and for any order with a refund (net after refunds).
  const storeCreditOrderIds = rawOrders.map((o) => o.id);

  const paymentsByOrder = new Map<string, OrderPaymentLedgerRow[]>();
  const claimRefundsByOrder = new Map<string, ClaimRefundLedgerRow[]>();
  if (storeCreditOrderIds.length > 0) {
    type PayRow = OrderPaymentLedgerRow & { order_id: string };
    type RefundRow = ClaimRefundLedgerRow & { order_id: string };
    const [{ data: payments }, { data: claimRefunds }] = await Promise.all([
      supabaseAdmin
        .from("order_payments")
        .select("order_id, amount_paid_usd, payment_status, payment_type")
        .in("order_id", storeCreditOrderIds),
      supabaseAdmin
        .from("claim_refunds")
        .select("order_id, amount_usd, status")
        .in("order_id", storeCreditOrderIds),
    ]);
    for (const [id, rows] of groupPaymentsByOrder((payments ?? []) as PayRow[])) paymentsByOrder.set(id, rows);
    for (const [id, rows] of groupClaimRefundsByOrder((claimRefunds ?? []) as RefundRow[])) claimRefundsByOrder.set(id, rows);
  }

  // Review warnings (migration_139) — fetched separately so the list still
  // loads in an environment where the migration isn't applied yet.
  const reviewById = new Map<string, { review_severity: string | null; capture_status: string | null }>();
  if (rawOrders.length > 0) {
    const { data: reviewRows, error: reviewErr } = await supabaseAdmin
      .from("orders")
      .select("id, capture_status, review_severity:review_flags->>severity")
      .in("id", rawOrders.map((o) => o.id));
    if (!reviewErr) {
      for (const r of (reviewRows ?? []) as unknown as { id: string; capture_status: string | null; review_severity: string | null }[]) {
        reviewById.set(r.id, { review_severity: r.review_severity, capture_status: r.capture_status });
      }
    }
  }

  const orders = rawOrders.map((o) => {
    const items = Array.isArray(o.order_items)
      ? o.order_items
      : [];
    const item_subtotal = items.reduce((s, i) => s + (i.price_usd ?? 0) * (i.quantity ?? 1), 0);
    const storeCreditUsedCents = o.store_credit_used_cents ?? 0;
    // Money sent back: Stripe refund rows in the ledger + claims cash refunds.
    const ledger = (paymentsByOrder.get(o.id) ?? []) as (OrderPaymentLedgerRow & { payment_type?: string | null })[];
    const refunded_cents =
      ledger
        .filter((p) => (p.payment_type === "refund" || Number(p.amount_paid_usd) < 0) && p.payment_status !== "failed" && p.payment_status !== "pending")
        .reduce((s, p) => s + Math.round(Math.abs(Number(p.amount_paid_usd)) * 100), 0) +
      (claimRefundsByOrder.get(o.id) ?? []).filter((r) => r.status === "succeeded").reduce((s, r) => s + Math.round(Number(r.amount_usd) * 100), 0);
    const refund_state = refunded_cents === 0 ? null : ledger.some((p) => p.payment_status === "refunded") || o.order_status === "order_refunded" ? "refunded" : "partially_refunded";
    const new_payment_cents = storeCreditUsedCents > 0 || refunded_cents > 0
      ? computeOrderRevenue(
          { amountTotalCents: o.amount_total, storeCreditUsedCents, orderStatus: o.order_status },
          paymentsByOrder.get(o.id) ?? [],
          claimRefundsByOrder.get(o.id) ?? []
        ).netRevenueCents
      : null;
    return {
      ...o,
      review_severity: reviewById.get(o.id)?.review_severity ?? null,
      capture_status: reviewById.get(o.id)?.capture_status ?? null,
      item_count: items.length,
      item_subtotal,
      new_payment_cents,
      refunded_cents,
      refund_state,
      order_items: undefined,
      shipments: undefined,
    };
  });

  return NextResponse.json({ orders, total: count ?? 0, page, limit });
}
