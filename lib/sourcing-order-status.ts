/**
 * Sourcing records follow their held order (see lib/sourcing-orders.ts).
 * Database-only on purpose: imported by lib/order-resources.ts, which must not
 * pull in the Stripe client.
 */
import { supabaseAdmin } from "@/lib/supabase-admin";

/** The sourcing request whose final purchase is this order, if any. */
async function sourcingPurchaseOf(orderId: string) {
  const { data } = await supabaseAdmin
    .from("sourcing_requests").select("id, sourcing_status").eq("purchase_order_id", orderId).maybeSingle();
  return data;
}

/** Payment captured: the sourcing request is fulfilled. Idempotent. */
export async function onSourcingOrderCaptured(orderId: string): Promise<void> {
  const req = await sourcingPurchaseOf(orderId);
  if (!req) return;
  const nowIso = new Date().toISOString();

  const { data: offer } = await supabaseAdmin
    .from("sourcing_checkout_offers")
    .select("id, sourcing_attempt_id, sourcing_attempt_option_id, status")
    .eq("order_id", orderId).maybeSingle();
  if (offer && offer.status !== "paid") {
    await supabaseAdmin.from("sourcing_checkout_offers").update({ status: "paid", paid_at: nowIso, updated_at: nowIso }).eq("id", offer.id);
    await supabaseAdmin.from("sourcing_attempt_options").update({ status: "paid", updated_at: nowIso }).eq("id", offer.sourcing_attempt_option_id);
    await supabaseAdmin.from("sourcing_attempts").update({ status: "accepted", updated_at: nowIso }).eq("id", offer.sourcing_attempt_id);
  }
  if (req.sourcing_status !== "fulfilled") {
    await supabaseAdmin.from("sourcing_requests").update({ sourcing_status: "fulfilled", updated_at: nowIso }).eq("id", req.id);
  }
}

/**
 * Authorization released (piece unavailable, expired or cancelled hold): the
 * request goes back to sourcing. Called once per order from
 * releaseOrderResources, which also returns the consumed sourcing credit.
 */
export async function onSourcingOrderReleased(orderId: string): Promise<void> {
  const req = await sourcingPurchaseOf(orderId);
  if (!req) return;
  const nowIso = new Date().toISOString();

  const { data: offer } = await supabaseAdmin
    .from("sourcing_checkout_offers").select("id, sourcing_attempt_option_id, status").eq("order_id", orderId).maybeSingle();
  if (offer && offer.status !== "paid") {
    await supabaseAdmin.from("sourcing_checkout_offers").update({ status: "canceled", updated_at: nowIso }).eq("id", offer.id);
    await supabaseAdmin.from("sourcing_attempt_options").update({ status: "expired", updated_at: nowIso }).eq("id", offer.sourcing_attempt_option_id);
  }
  if (req.sourcing_status === "purchase_authorized" || req.sourcing_status === "accepted_pending_checkout") {
    await supabaseAdmin.from("sourcing_requests")
      .update({ sourcing_status: "in_progress", updated_at: nowIso })
      .eq("id", req.id);
  }
}
