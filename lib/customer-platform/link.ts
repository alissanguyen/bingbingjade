/**
 * Resolve the permanent customer identity after a verified OTP — SERVER-ONLY.
 * All decisions live in the customer_account_link() SQL function
 * (migration_146) so they are atomic, serialized per email, and idempotent.
 */

import { supabaseAdmin } from "../supabase-admin";
import { historicalLinkingEnabled } from "./flags";
import { isSharedDataTestDeployment } from "../test-environment";

export type LinkResult =
  | {
      status: "ok";
      customerId: string;
      created: boolean;
      activated: boolean;
      ordersLinked: number;
      storeCreditsLinked: number;
      reviewsOpened: number;
    }
  | { status: "restricted" | "closed" | "conflict" | "error" };

type RawLink = {
  status: string;
  customer_id: string | null;
  created?: boolean;
  activated?: boolean;
  orders_linked?: number;
  store_credits_linked?: number;
  reviews_opened?: number;
};

export function interpretLinkResult(raw: RawLink | null): LinkResult {
  if (!raw) return { status: "error" };
  if (raw.status === "ok" && raw.customer_id) {
    return {
      status: "ok",
      customerId: raw.customer_id,
      created: !!raw.created,
      activated: !!raw.activated,
      ordersLinked: raw.orders_linked ?? 0,
      storeCreditsLinked: raw.store_credits_linked ?? 0,
      reviewsOpened: raw.reviews_opened ?? 0,
    };
  }
  if (raw.status === "restricted" || raw.status === "closed" || raw.status === "conflict") return { status: raw.status };
  return { status: "error" };
}

export async function linkCustomerAccount(authUserId: string, email: string): Promise<LinkResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await supabaseAdmin.rpc("customer_account_link", {
      p_auth_user_id: authUserId,
      p_email: email,
      // Never backfill on a test deployment (shared production database):
      // signing in there must not attach orders or store credits to anyone.
      p_backfill: historicalLinkingEnabled() && !isSharedDataTestDeployment(),
    });
    if (!error) return interpretLinkResult(data as RawLink);
    // 40001 = a checkout created the customer row concurrently; retry once.
    if (error.code === "40001" && attempt === 0) continue;
    console.error("[customer-auth] account link failed", { code: error.code });
    return { status: "error" };
  }
  return { status: "error" };
}
