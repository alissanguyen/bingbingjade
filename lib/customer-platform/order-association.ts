/**
 * Signed-in checkout → order association — SERVER-ONLY.
 *
 * Guest checkout is unchanged: orders.customer_id is still assigned by
 * upsertCustomer from the checkout email exactly as before. When a customer
 * is signed in we ADDITIONALLY record orders.placed_by_customer_id, so the
 * order appears in their account even when they typed a different email
 * (e.g. a gift purchase). Nothing here touches amounts, capture, or status,
 * and every function swallows its own errors: account bookkeeping can never
 * fail or delay a checkout.
 */

import { supabaseAdmin } from "../supabase-admin";
import { customerAccountsEnabled } from "./flags";
import { getCustomerSession } from "./session";

/** Stripe metadata key carrying the server-resolved account id to the webhook. */
export const ACCOUNT_METADATA_KEY = "acct_cid";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signed-in customer's id from the httpOnly session cookie, or null. Never throws. */
export async function signedInCustomerIdForCheckout(): Promise<string | null> {
  if (!customerAccountsEnabled()) return null;
  try {
    return (await getCustomerSession())?.customer.id ?? null;
  } catch {
    return null;
  }
}

export function accountMetadata(customerId: string | null): Record<string, string> {
  return customerId ? { [ACCOUNT_METADATA_KEY]: customerId } : {};
}

/** Set placed_by_customer_id once (never overwrites). Never throws. */
export async function recordPlacedByCustomer(orderId: string, customerId: string | null | undefined): Promise<void> {
  if (!customerId || !UUID.test(customerId) || !orderId) return;
  try {
    const { error } = await supabaseAdmin
      .from("orders")
      .update({ placed_by_customer_id: customerId })
      .eq("id", orderId)
      .is("placed_by_customer_id", null);
    if (error) console.error("[customer-accounts] placed_by association failed:", error.code);
  } catch (err) {
    console.error("[customer-accounts] placed_by association threw:", err instanceof Error ? err.name : "unknown");
  }
}
