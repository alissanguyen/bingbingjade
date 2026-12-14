/**
 * Checkout holds — a short, atomic hold on each one-of-a-kind piece while a
 * customer is on Stripe-hosted Checkout (migration_139.claim_checkout_holds).
 *
 * Lifecycle of a piece:
 *   cart → hold (≤ Stripe session lifetime + grace) → Checkout completes →
 *   order created, piece marked sold (the existing reservation while the
 *   order awaits admin approval) → hold deleted.
 *   Abandoned / expired / cancelled session → hold deleted (or simply
 *   expires), piece stays available.
 *
 * A customer who goes back from Stripe and checks out again keeps their own
 * hold (same hold_ref); the earlier Checkout Session is expired so only one
 * session per piece can ever be paid.
 *
 * Server-only. Never trust a client availability check — this is the guard.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";

export type HoldItem = { productId: string; optionId: string | null };

export type ClaimResult =
  | { ok: true; priorSessionIds: string[]; enforced: boolean }
  /** unavailable: sold, delisted or archived in the moment before the hold (not someone else's checkout). */
  | { ok: false; conflictProductId: string | null; unavailable?: boolean };

const HOLD_REF_RE = /^[A-Za-z0-9_-]{16,80}$/;

export function isValidHoldRef(ref: unknown): ref is string {
  return typeof ref === "string" && HOLD_REF_RE.test(ref);
}

export async function claimCheckoutHolds(holdRef: string, items: HoldItem[], expiresAt: Date): Promise<ClaimResult> {
  const { data, error } = await supabaseAdmin.rpc("claim_checkout_holds", {
    p_hold_ref: holdRef,
    p_items: items.map((i) => ({ product_id: i.productId, option_id: i.optionId })),
    p_expires_at: expiresAt.toISOString(),
  });
  if (!error) return { ok: true, priorSessionIds: ((data as string[] | null) ?? []).filter(Boolean), enforced: true };

  const msg = error.message ?? "";
  const conflict = /CHECKOUT_HOLD_CONFLICT:([0-9a-f-]{36})/i.exec(msg);
  if (conflict || msg.includes("CHECKOUT_HOLD_CONFLICT")) return { ok: false, conflictProductId: conflict?.[1] ?? null };

  const gone = /PRODUCT_UNAVAILABLE:([0-9a-f-]{36})/i.exec(msg);
  if (gone) return { ok: false, conflictProductId: gone[1], unavailable: true };

  const missingFn = (error as { code?: string }).code === "PGRST202" || /could not find the function/i.test(msg);
  if (missingFn) {
    // migration_139 not applied yet — keep checkout working (pre-release behavior: no hold).
    console.warn("[checkout-holds] claim_checkout_holds() missing — apply migration_139. Proceeding without a hold.");
    return { ok: true, priorSessionIds: [], enforced: false };
  }
  throw new Error(`claim_checkout_holds failed: ${msg}`);
}

export async function attachSessionToHolds(holdRef: string, sessionId: string): Promise<void> {
  const { error } = await supabaseAdmin.from("checkout_holds").update({ stripe_session_id: sessionId }).eq("hold_ref", holdRef);
  if (error) console.error("[checkout-holds] attach session failed (non-fatal):", error.message);
}

export async function releaseHoldsForRef(holdRef: string): Promise<void> {
  const { error } = await supabaseAdmin.from("checkout_holds").delete().eq("hold_ref", holdRef);
  if (error) console.error("[checkout-holds] release by ref failed (non-fatal):", error.message);
}

export async function releaseHoldsForSession(sessionId: string): Promise<void> {
  const { error } = await supabaseAdmin.from("checkout_holds").delete().eq("stripe_session_id", sessionId);
  if (error) console.error("[checkout-holds] release by session failed (non-fatal):", error.message);
}
