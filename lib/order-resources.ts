/**
 * Release everything an uncaptured order was holding — exactly once.
 *
 * Used when an authorization is declined by the admin (release-authorization
 * route) or cancelled/expired on Stripe's side (payment_intent.canceled
 * webhook). Releases:
 *   - the piece(s): products / options back to 'available'
 *   - store credit used on the order (restored to the credit's balance)
 *   - the coupon redemption (status → cancelled, so the code's limits free up)
 *   - a pending referral (status → cancelled; no reward will be issued)
 *
 * Guarded by orders.resources_released_at (migration_139): a conditional
 * update claims the release, so a webhook and an admin click racing each
 * other can never restore store credit twice.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { restoreStoreCredit } from "@/lib/store-credit";

function isMissingColumn(err: { code?: string; message?: string } | null): boolean {
  return !!err && (err.code === "42703" || err.code === "PGRST204" || /resources_released_at/.test(err.message ?? ""));
}

export async function releaseOrderResources(
  orderId: string,
  opts: {
    reason: string;
    createdBy: string;
    /**
     * Only the admin release route sets this: before migration_139 it was the
     * sole release path, so running unguarded there keeps the old behavior.
     */
    allowWithoutGuard?: boolean;
  }
): Promise<{ released: boolean }> {
  const nowIso = new Date().toISOString();
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("orders")
    .update({ resources_released_at: nowIso })
    .eq("id", orderId)
    .is("resources_released_at", null)
    .select("id")
    .maybeSingle();

  if (claimErr) {
    if (!(isMissingColumn(claimErr) && opts.allowWithoutGuard)) {
      console.error("[order-resources] Could not claim release for order", orderId, claimErr.message);
      return { released: false };
    }
  } else if (!claimed) {
    return { released: false }; // already released
  }

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, order_number, store_credit_id, store_credit_used_cents")
    .eq("id", orderId)
    .maybeSingle();
  if (!order) return { released: false };

  if (order.store_credit_id && (order.store_credit_used_cents ?? 0) > 0) {
    try {
      await restoreStoreCredit({
        storeCreditId: order.store_credit_id,
        amountCents: order.store_credit_used_cents,
        orderId: order.id,
        reason: opts.reason,
        createdBy: opts.createdBy,
      });
    } catch (err) {
      console.error("[order-resources] Store credit restore failed for order", orderId, err);
    }
  }

  const { data: items } = await supabaseAdmin.from("order_items").select("product_id, product_option_id").eq("order_id", orderId);
  const productIds = [...new Set((items ?? []).map((i) => i.product_id).filter((v): v is string => !!v))];
  const optionIds = (items ?? []).map((i) => i.product_option_id).filter((v): v is string => !!v);
  if (optionIds.length > 0) {
    await supabaseAdmin.from("product_options").update({ status: "available" }).in("id", optionIds);
  }
  if (productIds.length > 0) {
    // Only pieces this order marked sold — never un-archive or override another state.
    await supabaseAdmin.from("products").update({ status: "available" }).in("id", productIds).eq("status", "sold");
  }

  await supabaseAdmin.from("coupon_redemptions").update({ status: "cancelled" }).eq("order_id", orderId).neq("status", "cancelled");
  await supabaseAdmin.from("referrals").update({ status: "cancelled" }).eq("referred_order_id", orderId).in("status", ["pending", "qualified"]);

  return { released: true };
}
