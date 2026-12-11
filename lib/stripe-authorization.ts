/**
 * Authorization facts read from a Stripe PaymentIntent — the actual payment
 * method used and the real capture deadline.
 *
 * Card authorizations carry Stripe's own deadline in
 * latest_charge.payment_method_details.card.capture_before; that is used
 * whenever present (source 'stripe'). Other methods don't expose one, so the
 * documented per-method window in lib/shipping.ts is used as an estimate
 * (source 'estimated') and labelled as such in the admin. Neither value ever
 * gates a capture by itself — the capture route always re-checks the live
 * PaymentIntent status.
 *
 * Retrieve the PaymentIntent with expand: ["latest_charge"].
 */

import type Stripe from "stripe";
import { MANUAL_CAPTURE_WINDOW_DAYS } from "./shipping";

export interface AuthorizationFacts {
  paymentMethod: string | null;
  expiresAt: string;
  source: "stripe" | "estimated";
}

export function authorizationFacts(pi: Stripe.PaymentIntent, nowMs: number = Date.now()): AuthorizationFacts {
  const charge = typeof pi.latest_charge === "object" && pi.latest_charge ? (pi.latest_charge as Stripe.Charge) : null;
  const details = charge?.payment_method_details ?? null;
  // The method actually used — not payment_method_types[0], which is just the
  // first method the session offered.
  const paymentMethod = details?.type ?? (pi.payment_method_types?.length === 1 ? pi.payment_method_types[0] : null);

  const captureBefore = (details?.card as { capture_before?: number } | undefined)?.capture_before;
  if (typeof captureBefore === "number" && captureBefore > 0) {
    return { paymentMethod, expiresAt: new Date(captureBefore * 1000).toISOString(), source: "stripe" };
  }

  const authorizedAtMs = charge?.created ? charge.created * 1000 : nowMs;
  const days = paymentMethod && paymentMethod in MANUAL_CAPTURE_WINDOW_DAYS
    ? MANUAL_CAPTURE_WINDOW_DAYS[paymentMethod as keyof typeof MANUAL_CAPTURE_WINDOW_DAYS]
    : 7;
  return { paymentMethod, expiresAt: new Date(authorizedAtMs + days * 86_400_000).toISOString(), source: "estimated" };
}
