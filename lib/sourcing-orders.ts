/**
 * Custom sourcing final purchases as real held orders.
 *
 * Both ways a customer pays for a sourced piece — the offer checkout
 * (/checkout/custom-sourcing/[offer]) and an admin-generated private checkout
 * link — authorize the card at checkout (capture_method: manual), exactly like
 * Sourced for You product orders. On checkout completion the webhook calls
 * createSourcingOrder(), which records a normal order (order_type 'custom',
 * awaiting vendor confirmation) so the admin captures or releases it from
 * Orders admin with the same buttons, expiry reminders, shipments,
 * confirmation emails and sales reporting.
 *
 * The sourcing records follow the order:
 *   authorized  offer 'authorized', request 'purchase_authorized' and linked
 *               via purchase_order_id, sourcing credit consumed (so it can't
 *               be spent twice)
 *   captured    onSourcingOrderCaptured(): offer/option 'paid', attempt
 *               'accepted', request 'fulfilled'
 *   released    onSourcingOrderReleased() (from releaseOrderResources):
 *               offer 'canceled', option 'expired' (piece unavailable),
 *               request back to 'in_progress'; the consumed sourcing credit
 *               is returned by releaseOrderResources for every order.
 */
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { stripe } from "@/lib/stripe";
import { authorizationFacts } from "@/lib/stripe-authorization";
import {
  upsertCustomer, saveShippingAddress, generateOrderNumber, recordOrderPayment, createShipmentsForOrder,
  fetchEmailItems, sendAvailabilityConfirmationEmail, sendOrderConfirmationEmail,
  type EmailShippingAddress,
} from "@/lib/orders";
import { reviewNewOrder } from "@/lib/order-review";
import { normalizeEmail } from "@/lib/discount";
import { onSourcingOrderCaptured } from "@/lib/sourcing-order-status";

export { onSourcingOrderCaptured, onSourcingOrderReleased } from "@/lib/sourcing-order-status";

export type SourcingPurchaseKind = "offer" | "private_link";

export interface CreateSourcingOrderParams {
  kind: SourcingPurchaseKind;
  session: Stripe.Checkout.Session;
  sourcingRequestId: string;
  /** Offer checkout only. */
  offerId?: string | null;
  itemName: string;
  itemPriceCents: number;
  sourcingCreditAppliedCents: number;
  /** Fallback when Stripe didn't return an email (offers always have one). */
  fallbackEmail?: string | null;
}

const clean = (v: string | null | undefined) => {
  const t = (v ?? "").trim();
  return t.length > 0 ? t : null;
};

export function paymentIntentIdOf(session: Stripe.Checkout.Session): string | null {
  return typeof session.payment_intent === "string"
    ? session.payment_intent
    : (session.payment_intent as { id?: string } | null)?.id ?? null;
}

/**
 * Fee / shipping / tax breakdown from the session's line items. Pre-coupon
 * amounts (amount_subtotal): the sourcing credit is a single coupon spread
 * across every line by Stripe and is recorded separately on the order.
 */
export async function sourcingFeeBreakdown(sessionId: string, isBnpl: boolean): Promise<Record<string, number> | null> {
  try {
    const lineItems = await stripe.checkout.sessions.listLineItems(sessionId, { limit: 20 });
    let shipping = 0, fee = 0, tax = 0;
    for (const li of lineItems.data) {
      const name = (li.description ?? "").trim();
      const amount = li.amount_subtotal ?? li.amount_total ?? 0;
      if (name.startsWith("Shipping")) shipping += amount;
      else if (name.startsWith("Transaction Fee") || name.startsWith("Installment Fee")) fee += amount;
      else if (name.toLowerCase().includes("sales tax") || name === "Tax") tax += amount;
    }
    const out: Record<string, number> = {};
    if (shipping > 0) out.shipping = shipping / 100;
    if (fee > 0) out[isBnpl ? "bnpl" : "paypal"] = fee / 100;
    if (tax > 0) out.tax = tax / 100;
    return Object.keys(out).length > 0 ? out : null;
  } catch (err) {
    console.error("[sourcing-orders] Failed to read line items for fee breakdown (non-fatal):", err);
    return null;
  }
}

function resolveAddress(session: Stripe.Checkout.Session) {
  const md = session.metadata ?? {};
  if (clean(md.ship_line1)) {
    return {
      name: clean(md.ship_name) ?? clean(session.customer_details?.name),
      line1: clean(md.ship_line1)!,
      line2: clean(md.ship_line2),
      city: clean(md.ship_city),
      state: clean(md.ship_state),
      postal: clean(md.ship_postal),
      country: clean(md.ship_country),
      taxIdCiphertext: clean(md.ship_tax_id_enc),
      taxIdLast4: clean(md.ship_tax_id_last4),
    };
  }
  const s = session.collected_information?.shipping_details ?? null;
  if (!s?.address?.line1) return null;
  return {
    name: clean(s.name) ?? clean(session.customer_details?.name),
    line1: s.address.line1,
    line2: clean(s.address.line2),
    city: clean(s.address.city),
    state: clean(s.address.state),
    postal: clean(s.address.postal_code),
    country: clean(s.address.country),
    taxIdCiphertext: null,
    taxIdLast4: null,
  };
}

/**
 * Record a completed sourcing checkout as an order. Idempotent per Stripe
 * session: a webhook retry returns the order already created.
 */
export async function createSourcingOrder(p: CreateSourcingOrderParams): Promise<{ orderId: string; orderNumber: string | null; created: boolean }> {
  const { session } = p;

  const { data: existing } = await supabaseAdmin
    .from("orders").select("id, order_number").eq("stripe_session_id", session.id).maybeSingle();
  if (existing) return { orderId: existing.id, orderNumber: existing.order_number ?? null, created: false };

  const paymentIntentId = paymentIntentIdOf(session);
  const isBnpl = session.metadata?.payment_method === "bnpl";

  // Authorization state from the PaymentIntent itself, never the session.
  let isManualCapture = session.metadata?.capture_mode === "manual";
  let capturePaymentMethod: string | null = null;
  let latestStripeStatus: string | null = null;
  let authorizationExpiresAt: string | null = null;
  let authorizationPending = false;
  if (paymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
      latestStripeStatus = pi.status;
      const facts = authorizationFacts(pi);
      capturePaymentMethod = facts.paymentMethod;
      if (pi.status === "succeeded") {
        isManualCapture = false; // captured already (legacy session): record as paid
      } else if (isManualCapture) {
        authorizationExpiresAt = facts.expiresAt;
        authorizationPending = pi.status !== "requires_capture";
      }
    } catch (err) {
      console.error("[sourcing-orders] PaymentIntent lookup failed (non-fatal):", err);
    }
  }
  if (isManualCapture && !authorizationExpiresAt) {
    authorizationExpiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  }

  const stripeEmail = session.customer_details?.email ?? session.customer_email ?? p.fallbackEmail ?? null;
  const customerEmail = stripeEmail ? normalizeEmail(stripeEmail) : null;
  const addr = resolveAddress(session);
  const customerName = clean(session.customer_details?.name) ?? addr?.name ?? null;
  const customerPhone = session.customer_details?.phone ?? null;
  const stripeCustomerId = typeof session.customer === "string" ? session.customer : null;

  let customerId: string | null = null;
  if (customerEmail && customerName) {
    try {
      customerId = await upsertCustomer({ name: customerName, email: customerEmail, phone: customerPhone, stripeCustomerId });
    } catch (err) {
      console.error("[sourcing-orders] Customer upsert failed (non-fatal):", err);
    }
  }

  let shippingAddressId: string | null = null;
  if (customerId && addr?.line1 && addr.city && addr.postal && addr.country) {
    try {
      shippingAddressId = await saveShippingAddress({
        customerId,
        recipientName: addr.name ?? null,
        line1: addr.line1,
        line2: addr.line2 ?? null,
        city: addr.city,
        state: addr.state ?? "",
        postal: addr.postal,
        country: addr.country,
        taxIdCiphertext: addr.taxIdCiphertext ?? null,
        taxIdLast4: addr.taxIdLast4 ?? null,
      });
    } catch (err) {
      console.error("[sourcing-orders] Address save failed (non-fatal):", err);
    }
  }

  let orderNumber: string | null = null;
  try { orderNumber = await generateOrderNumber(); } catch (err) {
    console.error("[sourcing-orders] Order number generation failed (non-fatal):", err);
  }

  const stripeAmountCents = session.amount_total ?? 0;
  const feeBreakdown = await sourcingFeeBreakdown(session.id, isBnpl);
  const nowIso = new Date().toISOString();

  const { data: order, error: orderErr } = await supabaseAdmin.from("orders").insert({
    stripe_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId,
    stripe_customer_id: stripeCustomerId,
    order_number: orderNumber,
    order_type: "custom",
    customer_id: customerId,
    customer_email: customerEmail,
    customer_name: customerName,
    customer_phone_snapshot: customerPhone,
    // As for product checkouts, sourcing credit is netted out of the total.
    amount_total: stripeAmountCents,
    currency: session.currency ?? "usd",
    status: isManualCapture ? "unpaid" : "paid",
    order_status: isManualCapture ? "awaiting_vendor_confirmation" : "order_confirmed",
    source: "stripe",
    shipping_address_id: shippingAddressId,
    fee_breakdown: feeBreakdown,
    ...(isManualCapture ? {
      capture_status: authorizationPending ? "authorization_pending" : "authorized",
      authorized_amount: stripeAmountCents,
      authorized_at: nowIso,
      authorization_expires_at: authorizationExpiresAt,
      latest_stripe_status: latestStripeStatus ?? "requires_capture",
      capture_payment_method: capturePaymentMethod,
    } : {}),
    discount_amount_cents: 0,
    sourcing_credit_applied: p.sourcingCreditAppliedCents,
    sourcing_request_id: p.sourcingRequestId,
    merchandise_subtotal_cents: p.itemPriceCents,
    stripe_amount_cents: stripeAmountCents,
    store_credit_used_cents: 0,
  }).select("id").single();

  if (orderErr || !order) {
    if ((orderErr as { code?: string } | null)?.code === "23505") {
      const { data: dup } = await supabaseAdmin.from("orders").select("id, order_number").eq("stripe_session_id", session.id).maybeSingle();
      if (dup) return { orderId: dup.id, orderNumber: dup.order_number ?? null, created: false };
    }
    throw new Error(`createSourcingOrder: failed to create order: ${orderErr?.message}`);
  }

  // The sourced piece isn't a catalog product: no product link, so releasing
  // the order can never flip a product's status.
  const { error: itemErr } = await supabaseAdmin.from("order_items").insert({
    order_id: order.id,
    product_id: null,
    product_name: p.itemName,
    price_usd: p.itemPriceCents / 100,
    quantity: 1,
    line_total: p.itemPriceCents / 100,
    inventory_type: "sourced_for_you",
  });
  if (itemErr) console.error("[sourcing-orders] order_items insert failed for order", order.id, itemErr.message);

  // Consume the sourcing credit now, so it can't be spent in a second checkout
  // while this one is held. Returned by releaseOrderResources if released.
  if (p.sourcingCreditAppliedCents > 0) {
    const { data: ledgerDup } = await supabaseAdmin
      .from("sourcing_credit_ledger").select("id")
      .eq("checkout_session_id", session.id).eq("event_type", "credit_consumed").maybeSingle();
    if (!ledgerDup) {
      const { data: req } = await supabaseAdmin
        .from("sourcing_requests").select("customer_email, user_id").eq("id", p.sourcingRequestId).maybeSingle();
      if (req) {
        await supabaseAdmin.from("sourcing_credit_ledger").insert({
          sourcing_request_id: p.sourcingRequestId,
          customer_email: req.customer_email,
          user_id: req.user_id ?? null,
          event_type: "credit_consumed",
          amount_cents: p.sourcingCreditAppliedCents,
          currency: "usd",
          order_id: order.id,
          checkout_session_id: session.id,
          ...(p.offerId ? { sourcing_checkout_offer_id: p.offerId } : {}),
          notes: `Applied to custom sourcing order ${orderNumber ?? order.id}`,
        });
      }
    }
  }

  // Link the sourcing records to the order.
  await supabaseAdmin.from("sourcing_requests")
    .update({ purchase_order_id: order.id, sourcing_status: isManualCapture ? "purchase_authorized" : "accepted_pending_checkout", updated_at: nowIso })
    .eq("id", p.sourcingRequestId);
  if (p.offerId) {
    await supabaseAdmin.from("sourcing_checkout_offers").update({
      status: isManualCapture ? "authorized" : "paid",
      order_id: order.id,
      stripe_checkout_session_id: session.id,
      stripe_payment_intent_id: paymentIntentId,
      ...(isManualCapture ? {} : { paid_at: nowIso }),
      updated_at: nowIso,
    }).eq("id", p.offerId);
  }

  try {
    await reviewNewOrder({
      orderId: order.id,
      subject: {
        email: customerEmail,
        phone: customerPhone,
        customerId,
        address: addr ? { line1: addr.line1, line2: addr.line2, city: addr.city, state: addr.state, postal: addr.postal, country: addr.country } : null,
      },
      discount: null,
    });
  } catch (err) {
    console.error("[sourcing-orders] Order review failed (non-fatal):", err);
  }

  if (!isManualCapture) {
    // Already captured (only a pre-hold legacy session): settle it now.
    if (paymentIntentId && stripeAmountCents > 0) {
      await recordOrderPayment({
        orderId: order.id, orderNumber, paymentIntentId, amountTotalCents: stripeAmountCents,
        currency: session.currency ?? "usd", createdAtIso: nowIso, notes: `Stripe Checkout ${session.id}`,
      });
    }
    await createShipmentsForOrder(order.id, orderNumber);
    await onSourcingOrderCaptured(order.id);
  }

  if (orderNumber && customerName && customerEmail) {
    try {
      const items = await fetchEmailItems(order.id);
      const shippingAddress: EmailShippingAddress = addr
        ? { name: addr.name, line1: addr.line1, line2: addr.line2, city: addr.city, state: addr.state, postal: addr.postal, country: addr.country }
        : null;
      if (isManualCapture) {
        await sendAvailabilityConfirmationEmail({
          orderNumber, customerName, customerEmail, authorizedAmountCents: stripeAmountCents, items,
          shippingAddress,
        });
      } else {
        await sendOrderConfirmationEmail({
          orderNumber, customerName, customerEmail, amountTotalCents: stripeAmountCents, items,
          shippingAddress,
        });
      }
    } catch (err) {
      console.error("[sourcing-orders] Confirmation email failed (non-fatal):", err);
    }
  }

  console.info("[sourcing-orders] Order", orderNumber ?? order.id, `(${p.kind})`, isManualCapture ? "authorized — awaiting capture" : "paid",
    "for sourcing request", p.sourcingRequestId);
  return { orderId: order.id, orderNumber, created: true };
}
