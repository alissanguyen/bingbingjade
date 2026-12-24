import { notFound } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveFirstImageUrl } from "@/lib/storage";
import { computeOrderRevenue, isRefundRow, storeCreditRefundCentsByOrder, REFUND_LIKE_STORE_CREDIT_REASONS, type OrderPaymentLedgerRow, type ClaimRefundLedgerRow, type StoreCreditReasonForRevenue } from "@/lib/revenue";
import { OrderDetailClient } from "./OrderDetailClient";
import { PricingBreakdownCard, type PricingBreakdown } from "./PricingBreakdownCard";
import type { OrderRefundLine } from "./OrderDetailClient";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { data } = await supabaseAdmin.from("orders").select("order_number").eq("id", id).single();
  return { title: data?.order_number ? `${data.order_number} — Admin` : "Order — Admin" };
}

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select(`
      *,
      order_items(*),
      shipping_address:customer_addresses(
        recipient_name, address_line1, address_line2,
        city, state_or_region, postal_code, country
      )
    `)
    .eq("id", id)
    .single();

  if (!order) notFound();

  // Strip server-only profit fields before serializing to the client component
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { cogs_cents: _cogs, ...orderForClient } = order as typeof order & { cogs_cents?: unknown };

  // Fetch shipments separately — safe to fail before migration_042 is run
  let shipments: unknown[] = [];
  try {
    const { data } = await supabaseAdmin
      .from("shipments")
      .select(`
        *,
        shipment_events(*),
        shipment_items(id, order_item_id)
      `)
      .eq("order_id", id);
    shipments = data ?? [];
  } catch {
    // Table doesn't exist yet — page loads without shipment data
  }

  // Fetch product images for each order item that has a product_id
  const productIds = (order.order_items as { product_id: string | null }[])
    .map((i) => i.product_id)
    .filter((id): id is string => !!id);

  let productImages: Record<string, string> = {};
  let productCogs: Record<string, number> = {};
  let productLinks: Record<string, string> = {};
  if (productIds.length > 0) {
    const [{ data: products }, { data: costs }] = await Promise.all([
      supabaseAdmin.from("products").select("id, images, slug, public_id").in("id", productIds),
      supabaseAdmin.from("product_costs").select("product_id, total_cogs_usd").in("product_id", productIds),
    ]);

    // resolveFirstImageUrl converts storage paths (wm/file.jpg) → full public URLs
    const resolved = await Promise.all(
      (products ?? []).map(async (p) => {
        const url = await resolveFirstImageUrl(p.images as string[]);
        return [p.id, url ?? ""] as [string, string];
      })
    );
    productImages = Object.fromEntries(resolved);
    productCogs = Object.fromEntries(
      (costs ?? []).map((c) => [c.product_id, Number(c.total_cogs_usd)])
    );
    productLinks = Object.fromEntries(
      (products ?? [])
        .filter((p) => p.slug && p.public_id)
        .map((p) => [p.id, `/products/${p.slug}-${p.public_id}`])
    );
  }

  // Canonical revenue breakdown (lib/revenue.ts) — same calculation the
  // Orders admin table and every accounting report use, so this page can
  // never show a different "new revenue" number than they do. Only needed
  // when store credit was involved; otherwise new revenue is amount_total.
  // The ledger is also needed for refunds: each Stripe refund is its own
  // negative row (lib/stripe-refund-sync.ts).
  let revenue = null as ReturnType<typeof computeOrderRevenue> | null;
  // Store credit given back for this order (refund-like credits issued from
  // it, credit restored after cancellation) and Stripe's own record (synced
  // balance transactions) — used to explain or flag a cancelled order.
  const pi = order.stripe_payment_intent_id as string | null;
  const [{ data: payments }, { data: claimRefunds }, { data: sourceCredits }, { data: restoredTxns }, stripeTxnsRes] = await Promise.all([
    supabaseAdmin.from("order_payments").select("amount_paid_usd, payment_status, payment_type, payment_provider, provider_transaction_id, payment_date").eq("order_id", id),
    supabaseAdmin.from("claim_refunds").select("amount_usd, status, stripe_refund_id, initiated_at").eq("order_id", id),
    supabaseAdmin.from("store_credits").select("id, code, reason, original_amount_cents, remaining_amount_cents, status, issued_at, source_order_id").eq("source_order_id", id),
    supabaseAdmin.from("store_credit_transactions").select("order_id, transaction_type, amount_cents, created_at, store_credit_id").eq("order_id", id).eq("transaction_type", "restored"),
    pi
      ? supabaseAdmin.from("stripe_balance_transactions").select("reporting_category, amount_cents").eq("payment_intent_id", pi)
      : Promise.resolve({ data: null, error: null }),
  ]);
  const refundLikeCredits = (sourceCredits ?? []).filter((c) => REFUND_LIKE_STORE_CREDIT_REASONS.has(c.reason as StoreCreditReasonForRevenue));
  const refunds: OrderRefundLine[] = [
    ...(payments ?? [])
      .filter((p) => isRefundRow(p) && p.payment_status !== "failed" && p.payment_status !== "pending")
      .map((p) => ({
        amountCents: Math.round(Math.abs(Number(p.amount_paid_usd)) * 100),
        date: p.payment_date as string | null,
        reference: p.provider_transaction_id as string | null,
        source: (p.payment_provider === "stripe" ? "stripe" : "manual") as OrderRefundLine["source"],
        label: p.payment_provider === "stripe" ? undefined : String(p.payment_provider ?? "manual"),
      })),
    ...(claimRefunds ?? [])
      .filter((r) => r.status === "succeeded")
      .map((r) => ({ amountCents: Math.round(Number(r.amount_usd) * 100), date: r.initiated_at as string | null, reference: r.stripe_refund_id as string | null, source: "claim" as const })),
    ...refundLikeCredits.map((c) => ({
      amountCents: c.original_amount_cents as number, date: c.issued_at as string | null, reference: c.code as string | null,
      source: "store_credit" as const, creditId: c.id as string, label: String(c.reason).replace(/_/g, " "),
    })),
    ...(restoredTxns ?? []).map((t) => ({
      amountCents: Math.abs(t.amount_cents as number), date: t.created_at as string | null, reference: null,
      source: "store_credit" as const, creditId: t.store_credit_id as string, label: "credit restored",
    })),
  ].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  const stripeTxns = stripeTxnsRes.error ? null : (stripeTxnsRes.data as { reporting_category: string | null; amount_cents: number }[] | null);
  const isCancelledOrder = order.order_status === "order_cancelled" || order.order_status === "order_refunded";
  if ((order.store_credit_used_cents ?? 0) > 0 || refunds.length > 0 || isCancelledOrder) {
    const creditRefund = storeCreditRefundCentsByOrder(refundLikeCredits as never, (restoredTxns ?? []) as never).get(id) ?? 0;
    revenue = computeOrderRevenue(
      { amountTotalCents: order.amount_total, storeCreditUsedCents: order.store_credit_used_cents, orderStatus: order.order_status },
      (payments ?? []) as OrderPaymentLedgerRow[],
      (claimRefunds ?? []) as ClaimRefundLedgerRow[],
      {
        storeCreditRefundCents: creditRefund,
        stripe: stripeTxns && stripeTxns.length > 0
          ? {
              chargedCents: stripeTxns.filter((t) => t.reporting_category === "charge").reduce((s, t) => s + t.amount_cents, 0),
              refundedCents: -stripeTxns.filter((t) => t.reporting_category === "refund").reduce((s, t) => s + t.amount_cents, 0),
            }
          : null,
      }
    );
  }

  // Internal pricing breakdown (lib/pricing/line-revenue.ts snapshot columns).
  const lines = order.order_items as Record<string, unknown>[];
  const [{ data: feeRows }, { data: ins }] = await Promise.all([
    supabaseAdmin.from("order_payments").select("payment_fee_usd, payment_status").eq("order_id", id),
    supabaseAdmin.from("order_fulfillment_costs").select("business_shipping_insurance_cost_usd").eq("order_id", id).maybeSingle(),
  ]);
  const cents = (v: unknown) => (v == null || v === "" ? null : Math.round(Number(v) * 100));
  const paidRows = (feeRows ?? []).filter((r) => r.payment_status !== "failed");
  const fb = (order.fee_breakdown ?? {}) as Record<string, unknown>;
  const lineActual = (l: Record<string, unknown>) => (l.merchandise_net_cents != null ? Number(l.merchandise_net_cents) : cents(l.line_total) ?? 0);
  const pricingBreakdown: PricingBreakdown = {
    recognized: order.capture_status ? order.capture_status === "captured" || order.capture_status === "partially_refunded" : order.status === "paid",
    hasSnapshot: lines.some((l) => l.pricing_basis === "embedded_buffer"),
    actualCents: lines.reduce((s, l) => s + lineActual(l), 0),
    adjustedCents: lines.reduce((s, l) => s + (l.adjusted_merchandise_cents != null ? Number(l.adjusted_merchandise_cents) : lineActual(l)), 0),
    bufferCents: lines.reduce((s, l) => s + lineActual(l) - (l.adjusted_merchandise_cents != null ? Number(l.adjusted_merchandise_cents) : lineActual(l)), 0),
    processingFeeCents: paidRows.length && paidRows.every((r) => r.payment_fee_usd != null) ? paidRows.reduce((s, r) => s + (cents(r.payment_fee_usd) ?? 0), 0) : null,
    customerFeeCents: (cents(fb.paypal) ?? 0) + (cents(fb.bnpl) ?? 0), // same keys the sales report reads
    insuranceExpenseCents: ins ? cents(ins.business_shipping_insurance_cost_usd) : null,
    customerInsuranceCents: cents(fb.insurance) ?? 0,
    cogsCents: (order as { cogs_cents?: number | null }).cogs_cents ?? null,
    cogsComplete: lines.every((l) => l.cost_basis == null || l.cost_basis !== "none"),
  };

  return (
    <>
      <AdminBarServer />
      <OrderDetailClient order={{ ...orderForClient, shipments }} productImages={productImages} productCogs={productCogs} productLinks={productLinks} revenue={revenue} refunds={refunds} />
      <PricingBreakdownCard b={pricingBreakdown} />
    </>
  );
}
