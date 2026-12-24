/**
 * POST /api/admin/orders/[id]/sync-refunds
 *
 * Pulls this order's refunds from Stripe and records any that are missing
 * from the order_payments ledger (lib/stripe-refund-sync.ts). Idempotent:
 * clicking twice records nothing new. Uses the server's Stripe key, so it
 * works against live payments in production.
 */
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { syncStripeRefundsForPaymentIntent } from "@/lib/stripe-refund-sync";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  const { data: order } = await supabaseAdmin.from("orders").select("id, stripe_payment_intent_id").eq("id", id).maybeSingle();
  if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
  if (!order.stripe_payment_intent_id) return NextResponse.json({ error: "This order wasn't paid through Stripe." }, { status: 400 });

  try {
    const result = await syncStripeRefundsForPaymentIntent(order.stripe_payment_intent_id);
    if (result.recorded || result.updated) {
      await logAudit({ actorUserId: "admin", action: "sync_stripe_refunds", entityType: "order", entityId: id, newValue: result });
    }
    revalidatePath(`/orders-admin/${id}`);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Refund sync failed." }, { status: 502 });
  }
}
