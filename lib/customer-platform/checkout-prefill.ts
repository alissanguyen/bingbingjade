"use client";

/**
 * Browser helper: fetch checkout prefill only when the signed-in display
 * hint is present, so guests make zero extra requests. Never throws.
 */

export type CheckoutPrefill = {
  email?: string;
  address?: { name: string; line1: string; line2: string; city: string; state: string; postal: string; country: string } | null;
};

export async function loadCheckoutPrefill(): Promise<CheckoutPrefill> {
  try {
    if (!/(?:^|;\s*)bbj_signed_in=1(?:;|$)/.test(document.cookie)) return {};
    const res = await fetch("/api/account/checkout-prefill", { cache: "no-store" });
    if (!res.ok) return {};
    return (await res.json()) as CheckoutPrefill;
  } catch {
    return {};
  }
}
