import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getSessionUser, isApproved, isCatalogContributor, approvedCreatedBy, SessionUser } from "@/lib/approved-auth";
import {
  computeOrderRevenue,
  groupPaymentsByOrder,
  groupClaimRefundsByOrder,
  storeCreditRefundCentsByOrder,
  type OrderPaymentLedgerRow,
  type ClaimRefundLedgerRow,
} from "@/lib/revenue";

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session || isCatalogContributor(session)) {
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
  let creditRefundByOrder = new Map<string, number>();
  if (storeCreditOrderIds.length > 0) {
    type PayRow = OrderPaymentLedgerRow & { order_id: string };
    type RefundRow = ClaimRefundLedgerRow & { order_id: string };
    const [{ data: payments }, { data: claimRefunds }, { data: sourceCredits }, { data: restoredTxns }] = await Promise.all([
      supabaseAdmin
        .from("order_payments")
        .select("order_id, amount_paid_usd, payment_status, payment_type")
        .in("order_id", storeCreditOrderIds),
      supabaseAdmin
        .from("claim_refunds")
        .select("order_id, amount_usd, status")
        .in("order_id", storeCreditOrderIds),
      // Store credit given back for these orders (not cash, reduces sales)
      supabaseAdmin
        .from("store_credits")
        .select("source_order_id, reason, original_amount_cents")
        .in("source_order_id", storeCreditOrderIds),
      supabaseAdmin
        .from("store_credit_transactions")
        .select("order_id, transaction_type, amount_cents")
        .eq("transaction_type", "restored")
        .in("order_id", storeCreditOrderIds),
    ]);
    creditRefundByOrder = storeCreditRefundCentsByOrder(sourceCredits ?? [], restoredTxns ?? []);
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
    // Shared model (lib/revenue): money refunds (Stripe, Zelle / manual,
    // claims) vs store credit given back, and a flag for cancelled orders
    // whose payment nothing explains.
    const ledger = paymentsByOrder.get(o.id) ?? [];
    const store_credit_refund_cents = creditRefundByOrder.get(o.id) ?? 0;
    const rev = computeOrderRevenue(
      { amountTotalCents: o.amount_total, storeCreditUsedCents, orderStatus: o.order_status },
      ledger,
      claimRefundsByOrder.get(o.id) ?? [],
      { storeCreditRefundCents: store_credit_refund_cents },
    );
    const refunded_cents = rev.monetaryRefundCents;
    const anyRefund = refunded_cents + store_credit_refund_cents;
    const refund_state = anyRefund === 0
      ? null
      : o.order_status === "order_refunded" || o.order_status === "order_cancelled" || rev.netCashCents === 0 && store_credit_refund_cents === 0
        ? "refunded"
        : "partially_refunded";
    const new_payment_cents = storeCreditUsedCents > 0 || anyRefund > 0 ? rev.netRevenueCents : null;
    return {
      ...o,
      review_severity: reviewById.get(o.id)?.review_severity ?? null,
      capture_status: reviewById.get(o.id)?.capture_status ?? null,
      item_count: items.length,
      item_subtotal,
      new_payment_cents,
      refunded_cents,
      store_credit_refund_cents,
      refund_state,
      net_sales_cents: rev.netSalesCents,
      needs_reconciliation: rev.reconciliation?.code ?? null,
      order_items: undefined,
      shipments: undefined,
    };
  });

  return NextResponse.json({ orders, total: count ?? 0, page, limit });
}
