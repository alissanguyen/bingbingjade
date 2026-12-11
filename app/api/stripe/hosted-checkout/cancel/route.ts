/**
 * POST /api/stripe/hosted-checkout/cancel — the customer came back from
 * Stripe Checkout without paying (cancel_url). Expires that Checkout Session
 * so it can no longer be paid and frees the pieces right away instead of
 * after the 30-minute session lifetime. The resulting
 * checkout.session.expired webhook releases any store-credit reservation.
 *
 * Requires both the session id and the browser's hold reference, and only
 * acts on a session whose metadata carries that same reference — one
 * customer can't cancel another's checkout.
 */

import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { isValidHoldRef, releaseHoldsForSession } from "@/lib/checkout/holds";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  let body: { sessionId?: string; holdRef?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { sessionId, holdRef } = body;
  if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId) || !isValidHoldRef(holdRef)) {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.hold_ref !== holdRef) return NextResponse.json({ ok: false }, { status: 403 });
    if (session.status === "open") await stripe.checkout.sessions.expire(sessionId);
    if (session.status !== "complete") await releaseHoldsForSession(sessionId);
  } catch (err) {
    console.error("[hosted-checkout/cancel] failed (non-fatal):", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false }, { status: 200 });
  }
  return NextResponse.json({ ok: true });
}
