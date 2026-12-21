/**
 * Custom sourcing deposit as an authorization hold.
 *
 * The deposit checkout (app/api/sourcing/checkout) authorizes the card
 * (capture_method: manual). The request waits as payment_status 'authorized'
 * until an admin either captures it (we take the request on: sourcing credit
 * is created, the customer gets the "request confirmed" email) or releases it
 * (we decline: the hold is cancelled, nothing is charged).
 *
 *   awaiting_payment → authorized → paid
 *                                 ↘ authorization_released
 *
 * Every admin action re-reads the PaymentIntent from Stripe and is idempotent,
 * so a double click or a race with the payment_intent.* webhooks is safe.
 */
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { stripe } from "@/lib/stripe";
import { authorizationFacts } from "@/lib/stripe-authorization";
import { CREDIT_VALIDITY_DAYS } from "@/lib/sourcing-classification";
import { sendDepositAuthorizedEmail, sendDepositConfirmationEmail, sendDepositReleasedEmail } from "@/lib/sourcing-emails";

const REQUEST_COLUMNS =
  "id, customer_email, customer_name, user_id, category, request_type, deposit_amount_cents, payment_status, " +
  "sourcing_status, stripe_checkout_session_id, stripe_payment_intent_id, public_token";

type DepositRow = {
  id: string;
  customer_email: string;
  customer_name: string | null;
  user_id: string | null;
  category: string;
  request_type: string;
  deposit_amount_cents: number;
  payment_status: string;
  sourcing_status: string;
  stripe_checkout_session_id: string | null;
  stripe_payment_intent_id: string | null;
  public_token: string | null;
};

const CANCELABLE_PI_STATUSES = new Set([
  "requires_payment_method", "requires_capture", "requires_confirmation", "requires_action", "processing",
]);

export class DepositHoldError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function loadRequest(id: string): Promise<DepositRow> {
  const { data } = await supabaseAdmin.from("sourcing_requests").select(REQUEST_COLUMNS).eq("id", id).maybeSingle();
  if (!data) throw new DepositHoldError("Sourcing request not found.", 404);
  return data as unknown as DepositRow;
}

/**
 * checkout.session.completed for a held deposit: record the authorization.
 * No credit yet: that is created at capture.
 */
export async function recordDepositAuthorization(session: Stripe.Checkout.Session, sourcingRequestId: string): Promise<void> {
  const req = await loadRequest(sourcingRequestId);
  if (req.payment_status !== "awaiting_payment") return; // idempotent

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;

  let expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  let method: string | null = null;
  let alreadyCaptured: Stripe.PaymentIntent | null = null;
  if (paymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
      const facts = authorizationFacts(pi);
      expiresAt = facts.expiresAt;
      method = facts.paymentMethod;
      if (pi.status === "succeeded") alreadyCaptured = pi;
    } catch (err) {
      console.error("[sourcing-deposits] PaymentIntent lookup failed (non-fatal):", err);
    }
  }

  const nowIso = new Date().toISOString();
  const { data: flipped } = await supabaseAdmin
    .from("sourcing_requests")
    .update({
      payment_status: "authorized",
      stripe_payment_intent_id: paymentIntentId,
      deposit_authorized_at: nowIso,
      deposit_authorization_expires_at: expiresAt,
      deposit_capture_payment_method: method,
      updated_at: nowIso,
    })
    .eq("id", req.id)
    .eq("payment_status", "awaiting_payment")
    .select("id")
    .maybeSingle();
  if (!flipped) return;

  if (alreadyCaptured) {
    await finalizeDepositCapture(req.id);
    return;
  }

  if (req.public_token) {
    await sendDepositAuthorizedEmail({
      customerName: req.customer_name ?? "",
      customerEmail: req.customer_email,
      publicToken: req.public_token,
      category: req.category,
      requestType: req.request_type,
      depositCents: req.deposit_amount_cents,
    }).catch(() => {});
  }
}

/**
 * Mark the deposit captured and create the sourcing credit. Idempotent: only
 * the call that flips 'authorized' → 'paid' creates the credit and emails.
 */
export async function finalizeDepositCapture(sourcingRequestId: string): Promise<{ captured: boolean }> {
  const nowIso = new Date().toISOString();
  const creditExpiresAt = new Date(Date.now() + CREDIT_VALIDITY_DAYS * 86_400_000).toISOString();
  const { data: flipped } = await supabaseAdmin
    .from("sourcing_requests")
    .update({ payment_status: "paid", paid_at: nowIso, credit_expires_at: creditExpiresAt, updated_at: nowIso })
    .eq("id", sourcingRequestId)
    .eq("payment_status", "authorized")
    .select(REQUEST_COLUMNS)
    .maybeSingle();
  if (!flipped) return { captured: false };
  const req = flipped as unknown as DepositRow;

  const { data: existingLedger } = await supabaseAdmin
    .from("sourcing_credit_ledger").select("id")
    .eq("sourcing_request_id", req.id).eq("event_type", "credit_created").maybeSingle();
  if (!existingLedger) {
    await supabaseAdmin.from("sourcing_credit_ledger").insert({
      sourcing_request_id: req.id,
      customer_email: req.customer_email,
      user_id: req.user_id ?? null,
      event_type: "credit_created",
      amount_cents: req.deposit_amount_cents,
      currency: "usd",
      checkout_session_id: req.stripe_checkout_session_id,
      notes: `Deposit captured (payment ${req.stripe_payment_intent_id ?? "unknown"})`,
    });
  }

  if (req.public_token) {
    await sendDepositConfirmationEmail({
      customerName: req.customer_name ?? "",
      customerEmail: req.customer_email,
      publicToken: req.public_token,
      category: req.category,
      requestType: req.request_type,
      depositCents: req.deposit_amount_cents,
    }).catch(() => {});
  }
  console.info("[sourcing-deposits] Deposit captured for", req.id, "— credit:", req.deposit_amount_cents);
  return { captured: true };
}

/** Admin: take the request on — capture the held deposit. */
export async function captureSourcingDeposit(sourcingRequestId: string): Promise<{ alreadyCaptured: boolean }> {
  const req = await loadRequest(sourcingRequestId);
  if (req.payment_status === "paid") return { alreadyCaptured: true };
  if (req.payment_status !== "authorized") {
    throw new DepositHoldError(`This deposit can't be captured (status: ${req.payment_status}).`, 409);
  }
  if (!req.stripe_payment_intent_id) throw new DepositHoldError("No Stripe payment is linked to this deposit.", 400);

  const pi = await stripe.paymentIntents.retrieve(req.stripe_payment_intent_id);
  if (pi.status === "succeeded") {
    await finalizeDepositCapture(req.id);
    return { alreadyCaptured: true };
  }
  if (pi.status !== "requires_capture") {
    throw new DepositHoldError(`The hold can no longer be captured (Stripe status: ${pi.status}).`, 409);
  }
  await stripe.paymentIntents.capture(req.stripe_payment_intent_id, {}, { idempotencyKey: `capture_sourcing_deposit_${req.id}` });
  await finalizeDepositCapture(req.id);
  return { alreadyCaptured: false };
}

async function markReleased(sourcingRequestId: string): Promise<DepositRow | null> {
  const nowIso = new Date().toISOString();
  const { data } = await supabaseAdmin
    .from("sourcing_requests")
    .update({
      payment_status: "authorization_released",
      sourcing_status: "cancelled",
      deposit_authorization_released_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", sourcingRequestId)
    .eq("payment_status", "authorized")
    .select(REQUEST_COLUMNS)
    .maybeSingle();
  return (data as unknown as DepositRow) ?? null;
}

/** Admin: decline the request — cancel the hold. Nothing is charged. */
export async function releaseSourcingDeposit(sourcingRequestId: string, opts: { notifyCustomer: boolean }): Promise<{ alreadyReleased: boolean }> {
  const req = await loadRequest(sourcingRequestId);
  if (req.payment_status === "authorization_released") return { alreadyReleased: true };
  if (req.payment_status !== "authorized") {
    throw new DepositHoldError(
      req.payment_status === "paid"
        ? "The deposit has already been captured. Refund it in Stripe instead."
        : `This deposit can't be released (status: ${req.payment_status}).`,
      409
    );
  }
  if (req.stripe_payment_intent_id) {
    const pi = await stripe.paymentIntents.retrieve(req.stripe_payment_intent_id);
    if (pi.status === "succeeded") {
      throw new DepositHoldError("The deposit was already captured on Stripe. Refund it instead.", 409);
    }
    if (CANCELABLE_PI_STATUSES.has(pi.status)) {
      await stripe.paymentIntents.cancel(req.stripe_payment_intent_id, {}, { idempotencyKey: `release_sourcing_deposit_${req.id}` });
    }
  }
  const released = await markReleased(req.id);
  if (released && opts.notifyCustomer) {
    await sendDepositReleasedEmail({
      customerName: released.customer_name ?? "",
      customerEmail: released.customer_email,
      depositCents: released.deposit_amount_cents,
    }).catch(() => {});
  }
  return { alreadyReleased: !released };
}

/**
 * Webhook reconciliation for a deposit hold. Returns true when the
 * PaymentIntent belonged to a held sourcing deposit.
 */
export async function reconcileDepositPaymentIntent(pi: Stripe.PaymentIntent): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("sourcing_requests").select("id, payment_status").eq("stripe_payment_intent_id", pi.id).maybeSingle();
  if (!data) return false;
  if (data.payment_status !== "authorized") return true;
  if (pi.status === "succeeded") {
    await finalizeDepositCapture(data.id);
  } else if (pi.status === "canceled") {
    // Expired or cancelled on Stripe: no email, the admin sees it in sourcing admin.
    await markReleased(data.id);
  }
  return true;
}
