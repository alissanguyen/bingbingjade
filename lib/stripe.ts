import Stripe from "stripe";
import { isSharedDataTestDeployment } from "./test-environment";

/**
 * Stripe client and webhook secret — SERVER-ONLY.
 *
 * Production chooses live keys when NEXT_PUBLIC_CHECKOUT_MODE is "live" (as
 * before). A restricted test deployment (Preview: shared production data,
 * see lib/test-environment.ts) NEVER uses live keys, whatever that public
 * variable says, and refuses to run at all if the "test" key it would use is
 * actually a live key — so Preview cannot create, capture or refund a live
 * payment. The key's own prefix is the authority, not a client-visible flag.
 */
type Mode = "live" | "test" | "invalid";

export function stripeKeyMode(key: string | undefined): Mode {
  if (!key) return "invalid";
  if (/^(sk|rk)_live_/.test(key)) return "live";
  if (/^(sk|rk)_test_/.test(key)) return "test";
  return "invalid";
}

export function selectStripeConfig(env: Record<string, string | undefined> = process.env): {
  secretKey: string | undefined;
  webhookSecret: string | undefined;
  /** true when payments made through this deployment are real money */
  live: boolean;
  /** why Stripe is disabled on this deployment, if it is */
  blocked: string | null;
} {
  const restricted = isSharedDataTestDeployment(env);
  const wantsLive = env.NEXT_PUBLIC_CHECKOUT_MODE === "live" && !restricted;
  const secretKey = wantsLive ? env.STRIPE_LIVE_SECRET_KEY : env.STRIPE_SECRET_KEY;
  const webhookSecret = wantsLive ? env.STRIPE_LIVE_WEBHOOK_SECRET : env.STRIPE_WEBHOOK_SECRET;
  const mode = stripeKeyMode(secretKey);
  let blocked: string | null = null;
  if (restricted && mode !== "test") blocked = "test deployment requires a Stripe TEST secret key (sk_test_/rk_test_)";
  return { secretKey, webhookSecret, live: wantsLive, blocked };
}

const config = selectStripeConfig();

if (config.blocked) console.error(`[stripe] disabled: ${config.blocked}`);

/** Live mode of this deployment's Stripe account (false on every test deployment). */
export const stripeLiveMode = config.live;

export const stripe = new Stripe(
  // A blocked deployment gets a key Stripe rejects, so every call fails
  // closed instead of reaching a live account.
  config.blocked ? "sk_test_blocked_on_this_deployment" : config.secretKey!,
  { apiVersion: "2026-02-25.clover", typescript: true }
);

export const webhookSecret = config.blocked ? undefined : config.webhookSecret!;
