import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { getSupersededSourceOrderIds, ledgerTotalsByOrder, type OrderPaymentStatus } from "@/lib/revenue";

export const dynamic = "force-dynamic";

function r2(n: number) {
  return Math.round(n * 100) / 100;
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = req.nextUrl;
  const from    = searchParams.get("from");
  const to      = searchParams.get("to");
  const page    = Math.max(1, parseInt(searchParams.get("page") ?? "1"));
  const limit   = Math.min(100, parseInt(searchParams.get("limit") ?? "50"));
  const offset  = (page - 1) * limit;

  let query = supabaseAdmin
    .from("orders")
    .select(`
      id, order_number, created_at, customer_name, customer_email, source,
      order_status, amount_total, store_credit_used_cents, discount_amount_cents,
      inventory_expense_amount, inventory_expense_source,
      stripe_session_id, stripe_payment_intent_id, fee_breakdown,
      order_items(id, product_id, product_name, option_label, price_usd, quantity, line_total),
      stripe_accounting_snapshots(stripe_fee_cents, stripe_net_cents, refunded_amount_cents, stripe_status),
      order_fulfillment_costs(label_cost_usd, business_shipping_insurance_cost_usd, supplies_cost_usd, dropoff_transport_cost_usd, other_fulfillment_cost_usd, notes)
    `, { count: "exact" })
    .neq("order_status", "order_cancelled")
    .neq("order_status", "order_refunded")
    .not("amount_total", "is", null)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (from) query = query.gte("created_at", from);
  if (to)   query = query.lte("created_at", to + "T23:59:59Z");

  const { data: orders, count, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Orders whose merchandise has been superseded by a redeemed store credit
  // (see lib/revenue.ts) — their Actual Item Revenue is zeroed below so the
  // same merchandise value isn't counted once as the original sale and
  // again as the replacement order it funded.
  const { data: refundCreditsForSupersession } = await supabaseAdmin
    .from("store_credits")
    .select("source_order_id, reason, original_amount_cents, remaining_amount_cents")
    .not("source_order_id", "is", null)
    .in("reason", ["canceled_order", "damaged_lost_package", "return", "claim_resolution", "exchange_credit"]);
  const supersededOrderIds = getSupersededSourceOrderIds(refundCreditsForSupersession ?? []);


  // Build order_payments map for this page of orders
  const orderIds = (orders ?? []).map(o => o.id as string);
  const paymentsMap: Record<string, {
    total_paid: number;
    total_fees: number;
    total_net: number;
    total_refunded: number;
    providers: string[];
  }> = {};
  if (orderIds.length > 0) {
    const { data: payments } = await supabaseAdmin
      .from("order_payments")
      .select("order_id, payment_provider, payment_type, amount_paid_usd, payment_fee_usd, net_received_usd, payment_status")
      .in("order_id", orderIds);

    // Shared ledger rule (lib/revenue): total_paid = received before refunds
    // (so a refund never shows as "amount due"); total_net = after fees and refunds.
    const totals = ledgerTotalsByOrder((payments ?? []).map((p) => ({ ...p, payment_status: p.payment_status as OrderPaymentStatus })) as never);
    for (const [oid, t] of totals) {
      if (t.collectedCents === 0 && t.refundedCents === 0) continue;
      paymentsMap[oid] = {
        total_paid: t.collectedCents / 100,
        total_fees: t.feeCents / 100,
        total_net: t.netReceivedCents / 100,
        total_refunded: t.refundedCents / 100,
        providers: t.providers,
      };
    }
  }

  const rows = (orders ?? []).map((o) => {
    const fees      = (o.fee_breakdown ?? {}) as Record<string, number>;
    const shipping  = fees.shipping  ?? 0;
    const insurance = fees.insurance ?? 0;
    const tax       = fees.tax       ?? 0;
    const feeDiscount = fees.discount ?? 0;

    const totalDollars = (o.amount_total as number) / 100;
    const items = (o.order_items ?? []) as {
      id: string; product_id: string | null; product_name: string;
      option_label: string | null; price_usd: number; quantity: number; line_total: number | null;
    }[];

    const listedSubtotal = items.reduce(
      (s, i) => s + (i.line_total != null ? Number(i.line_total) : (i.price_usd ?? 0) * (i.quantity ?? 1)), 0
    );
    const discountApplied = (o.discount_amount_cents as number | null)
      ? (o.discount_amount_cents as number) / 100
      : feeDiscount;
    const actualItemRevenue = supersededOrderIds.has(o.id as string)
      ? 0
      : totalDollars - shipping - insurance - tax;

    // Inventory expense (replaces COGS — set per-order in orders admin)
    const expSrc   = o.inventory_expense_source as string | null;
    const totalCogs  = (expSrc === "manual" || expSrc === "batch_allocated")
      ? Number(o.inventory_expense_amount ?? 0)
      : 0;
    const missingCogs = expSrc === null; // not yet recorded

    // Stripe snapshot (kept for raw receipt data, used as fee fallback)
    const snaps = (o.stripe_accounting_snapshots ?? []) as {
      stripe_fee_cents: number | null; stripe_net_cents: number | null;
      refunded_amount_cents: number | null; stripe_status: string | null;
    }[];
    const snap = snaps[0] ?? null;
    const stripeFeeFallback = snap?.stripe_fee_cents != null ? snap.stripe_fee_cents / 100 : null;
    const stripeNet = snap?.stripe_net_cents != null ? snap.stripe_net_cents / 100 : null;
    const refunded  = Math.max(snap?.refunded_amount_cents ? snap.refunded_amount_cents / 100 : 0, paymentsMap[o.id as string]?.total_refunded ?? 0);

    // Payment ledger (universal: Stripe + manual)
    const pm = paymentsMap[o.id as string] ?? null;
    const totalPaid     = pm ? r2(pm.total_paid) : null;   // null = no payments recorded yet
    const paymentFee    = pm ? r2(pm.total_fees) : (stripeFeeFallback != null ? r2(stripeFeeFallback) : null);
    const netReceived   = pm ? r2(pm.total_net) : stripeNet;
    const providers     = pm?.providers ?? (snap ? ["stripe"] : []);
    // Store credit already settled its own share of the order — only the
    // remaining cash portion should ever show up as owed/reconciled against.
    const storeCreditUsed = ((o.store_credit_used_cents as number | null) ?? 0) / 100;
    const cashOwed      = totalDollars - storeCreditUsed;
    const amountDue     = totalPaid != null ? r2(cashOwed - totalPaid) : null;

    // Reconciliation status
    let reconcileStatus = "no_payments";
    if (cashOwed <= 0.01) {
      reconcileStatus = "paid"; // fully covered by store credit
    } else if (totalPaid != null) {
      if (totalPaid >= cashOwed - 0.01) reconcileStatus = "paid";
      else if (totalPaid > 0) reconcileStatus = "partial";
      else reconcileStatus = "unpaid";
    }

    // Fulfillment
    const fc = ((o.order_fulfillment_costs ?? []) as {
      label_cost_usd: number; business_shipping_insurance_cost_usd: number;
      supplies_cost_usd: number; dropoff_transport_cost_usd: number;
      other_fulfillment_cost_usd: number; notes: string | null;
    }[])[0] ?? null;
    const labelCost    = fc?.label_cost_usd                       ?? 0;
    const insuranceCost= fc?.business_shipping_insurance_cost_usd ?? 0;
    const suppliesCost = fc?.supplies_cost_usd                    ?? 20;
    const dropoffCost  = fc?.dropoff_transport_cost_usd           ?? 0;
    const otherFCost   = fc?.other_fulfillment_cost_usd           ?? 0;
    const totalFulfillment = labelCost + insuranceCost + suppliesCost + dropoffCost + otherFCost;

    const effectiveFee = paymentFee ?? 0;
    const estimatedProfit = missingCogs && totalCogs === 0
      ? null
      : r2(
          (actualItemRevenue + shipping + insurance)
          - tax
          - effectiveFee
          - totalCogs
          - totalFulfillment
        );

    return {
      id:                   o.id,
      order_number:         o.order_number,
      created_at:           o.created_at,
      customer_name:        o.customer_name,
      customer_email:       o.customer_email,
      source:               o.source,
      order_status:         o.order_status,
      stripe_session_id:    o.stripe_session_id,
      stripe_pi_id:         o.stripe_payment_intent_id,
      // Revenue breakdown
      amount_total:         r2(totalDollars),
      listed_subtotal:      r2(listedSubtotal),
      discount_applied:     r2(discountApplied),
      actual_item_revenue:  r2(actualItemRevenue),
      shipping_charged:     r2(shipping),
      insurance_charged:    r2(insurance),
      sales_tax:            r2(tax),
      // Payment ledger
      total_paid:           totalPaid,
      payment_fee:          paymentFee,
      net_received:         netReceived,
      amount_due:           amountDue,
      reconcile_status:     reconcileStatus,
      payment_providers:    providers,
      // Stripe raw (kept for backward compat)
      stripe_fee:           stripeFeeFallback != null ? r2(stripeFeeFallback) : null,
      stripe_net:           stripeNet != null ? r2(stripeNet) : null,
      refunded:             r2(refunded),
      stripe_status:        snap?.stripe_status ?? null,
      has_stripe_data:      snap != null,
      // Costs
      total_cogs:           r2(totalCogs),
      missing_cogs:         missingCogs,
      label_cost:           r2(labelCost),
      insurance_cost:       r2(insuranceCost),
      supplies_cost:        r2(suppliesCost),
      dropoff_cost:         r2(dropoffCost),
      other_fulfillment:    r2(otherFCost),
      total_fulfillment:    r2(totalFulfillment),
      // Profit
      estimated_profit:     estimatedProfit,
      // Items
      items: items.map((i) => ({
        id:          i.id,
        product_id:  i.product_id,
        name:        i.product_name,
        option:      i.option_label,
        price:       i.price_usd,
        qty:         i.quantity,
        line_total:  i.line_total ?? r2((i.price_usd ?? 0) * (i.quantity ?? 1)),
      })),
    };
  });

  return NextResponse.json({ orders: rows, total: count ?? 0, page, limit });
}
