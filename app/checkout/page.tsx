import type { Metadata } from "next";
import { Suspense } from "react";
import { CheckoutClient } from "./CheckoutClient";
import { HostedCheckoutClient } from "./HostedCheckoutClient";

export const metadata: Metadata = {
  title: "Review Your Order — BingBing Jade",
  robots: { index: false },
};

/**
 * NEXT_PUBLIC_CHECKOUT_FLOW=hosted serves the simplified Stripe-hosted
 * checkout. Anything else (the default) keeps the legacy custom checkout —
 * unset the variable and redeploy to roll back.
 */
const HOSTED = process.env.NEXT_PUBLIC_CHECKOUT_FLOW === "hosted";

export default function CheckoutPage() {
  if (HOSTED) {
    return (
      <Suspense>
        <HostedCheckoutClient />
      </Suspense>
    );
  }
  return <CheckoutClient />;
}
