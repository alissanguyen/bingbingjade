import { ACTIVE_BNPL_METHODS } from "@/lib/shipping";

/**
 * Payment methods offered on hosted Checkout. Every one supports
 * capture_method = manual (authorize now, capture on admin approval):
 *   - card — also powers Apple Pay and Google Pay on Stripe's hosted page
 *   - link — Stripe Link, settles on card rails
 *   - klarna / afterpay_clearpay / affirm — verified end-to-end with manual
 *     capture (authorize, capture, cancel) — see lib/shipping.ts
 * Methods that can only capture immediately (e.g. Cash App Pay, bank
 * debits, wallets that settle instantly) are deliberately not listed. If a
 * listed method couldn't do manual capture, Stripe would reject the session
 * rather than silently auto-capture.
 *
 * BNPL stays US-only, as in the legacy checkout.
 */
export function hostedPaymentMethodTypes(country: string): string[] {
  const types = ["card"];
  if (process.env.STRIPE_DISABLE_LINK !== "1") types.push("link");
  if (country === "US") types.push(...ACTIVE_BNPL_METHODS);
  return types;
}
