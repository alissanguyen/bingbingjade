import { NextRequest, NextResponse } from "next/server";
import { stripe, webhookSecret, stripeLiveMode } from "@/lib/stripe";
import { rejectCrossModeEvent } from "@/lib/stripe-mode-guard";
import { deploymentKind, isSharedDataTestDeployment, TEST_DEPLOYMENT_REFUSAL } from "@/lib/test-environment";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { decodeCheckoutItems, decodeDiscountMeta } from "@/lib/stripe-metadata";
import type { MetaItem } from "@/lib/stripe-metadata";
import {
  upsertCustomer,
  saveShippingAddress,
  generateOrderNumber,
  createShipmentsForOrder,
  recordOrderPayment,
  finalizeProductOrder,
  syncOrderPaymentsRefundStatus,
  fetchEmailItems,
  sendLivestreamOrderPlacedEmail,
} from "@/lib/orders";
import { normalizeEmail } from "@/lib/discount";
import { CREDIT_VALIDITY_DAYS } from "@/lib/sourcing-classification";
import { sendDepositConfirmationEmail } from "@/lib/sourcing-emails";
import { MANUAL_CAPTURE_WINDOW_DAYS } from "@/lib/shipping";
import { releaseStoreCreditReservation } from "@/lib/store-credit";
import { handleServiceCheckoutCompleted, reconcileServicePaymentIntent } from "@/lib/service-requests";
import { releaseHoldsForSession } from "@/lib/checkout/holds";
import { releaseOrderResources } from "@/lib/order-resources";
import { createSourcingOrder } from "@/lib/sourcing-orders";
import { onSourcingOrderCaptured } from "@/lib/sourcing-order-status";
import { recordDepositAuthorization, reconcileDepositPaymentIntent } from "@/lib/sourcing-deposits";
import { authorizationFacts } from "@/lib/stripe-authorization";
import { beginWebhookEvent, finishWebhookEvent } from "@/lib/stripe-webhook-events";
import type Stripe from "stripe";
import { snapshotLinePricing } from "@/lib/pricing/line-pricing-store";
import { ACCOUNT_METADATA_KEY, recordPlacedByCustomer } from "@/lib/customer-platform/order-association";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const cleaned = cleanText(value);
    if (cleaned) return cleaned;
  }
  return null;
}

// Live mode comes from lib/stripe.ts (never live on a test deployment).
const isLive = stripeLiveMode;
// Unsigned "test" events are a local-development convenience only. Every
// deployment (production AND Preview, which share the production database)
// requires a valid Stripe signature.
const unsignedTestEventsAllowed = !isLive && deploymentKind() === "local";

export async function POST(req: NextRequest) {
  // Preview shares the production database: no payment event is processed
  // there (also refused in middleware). Test webhooks locally.
  if (isSharedDataTestDeployment()) {
    return NextResponse.json({ error: TEST_DEPLOYMENT_REFUSAL }, { status: 403 });
  }

  const rawBody = await req.arrayBuffer();
  const bodyBuffer = Buffer.from(rawBody);

  let event: Stripe.Event;

  const signature = req.headers.get("stripe-signature");
  if (!unsignedTestEventsAllowed || (signature && webhookSecret)) {
    // Production always, and test mode whenever Stripe (or the Stripe CLI)
    // signed the request: require a valid signature.
    const sig = signature;
    if (!sig || !webhookSecret) {
      return NextResponse.json({ error: "Missing stripe-signature or webhook secret." }, { status: 400 });
    }
    try {
      event = stripe.webhooks.constructEvent(bodyBuffer, sig, webhookSecret);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Webhook signature verification failed.";
      return NextResponse.json({ error: msg }, { status: 400 });
    }
  } else {
    // Test mode: accept either a full Stripe event object OR just { session_id: "cs_test_..." }
    // which we'll expand into a synthetic event by fetching the session from Stripe.
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyBuffer.toString());
    } catch {
      return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    }

    if (
      parsed &&
      typeof parsed === "object" &&
      "session_id" in parsed &&
      typeof (parsed as Record<string, unknown>).session_id === "string"
    ) {
      const sessionId = (parsed as Record<string, string>).session_id;
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      event = {
        id: `evt_test_local_${Date.now()}`,
        object: "event",
        type: "checkout.session.completed",
        data: { object: session },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        pending_webhooks: 0,
        request: null,
        api_version: "2026-02-25.clover",
      } as unknown as Stripe.Event;
    } else {
      event = parsed as Stripe.Event;
    }
  }

  // ── Mode guard: a test event never touches a real order (or vice versa) ────────
  const crossMode = await rejectCrossModeEvent(event, isLive);
  if (crossMode) return NextResponse.json({ error: crossMode }, { status: 400 });

  // ── Idempotent event processing ──────────────────────────────────────────────
  // Every handler below is itself idempotent (conditional updates / unique
  // keys); the event log additionally short-circuits a redelivery of an event
  // that already finished, so side effects such as emails can't repeat.
  const gate = await beginWebhookEvent(event);
  if (gate === "already_processed") return NextResponse.json({ received: true, duplicate: true });

  let response: NextResponse;
  try {
    response = await handleEvent(event);
  } catch (err) {
    await finishWebhookEvent(event.id, "failed", err instanceof Error ? err.message : String(err));
    throw err;
  }
  await finishWebhookEvent(event.id, response.status < 300 ? "processed" : "failed", response.status < 300 ? null : `HTTP ${response.status}`);
  return response;
}

async function handleEvent(event: Stripe.Event): Promise<NextResponse> {
  const supabase = supabaseAdmin;

  // ── charge.refunded — sync refunds issued directly in the Stripe dashboard ────
  if (event.type === "charge.refunded") {
    const charge = event.data.object as Stripe.Charge;
    const paymentIntentId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : (charge.payment_intent as { id?: string } | null)?.id ?? null;

    if (paymentIntentId) {
      const { data: existingOrder } = await supabase
        .from("orders")
        .select("id, status, capture_status")
        .eq("stripe_payment_intent_id", paymentIntentId)
        .maybeSingle();

      const isPartial = charge.amount_refunded < charge.amount;

      // Only a FULL refund marks the order order_refunded and zeroes its
      // revenue — a partial refund is a live order whose net revenue simply
      // decreases by the refunded amount (see lib/revenue.ts), not an order
      // that stops existing. This is a refund (money was already collected
      // and sent back), not a cancellation (sale never completed) — the two
      // used to share order_status = 'order_cancelled', which mislabeled the
      // customer-facing order page.
      if (existingOrder && !isPartial && existingOrder.status !== "refunded") {
        await supabase
          .from("orders")
          .update({ status: "refunded", order_status: "order_refunded" })
          .eq("id", existingOrder.id);
        console.info("[webhook] Marked order", existingOrder.id, "as refunded via charge.refunded event");
      }

      // Manual-capture orders: track partial vs full refund on capture_status,
      // separately from the legacy `status` field above.
      if (existingOrder?.capture_status && existingOrder.capture_status !== "refunded") {
        await supabase
          .from("orders")
          .update({ capture_status: isPartial ? "partially_refunded" : "refunded" })
          .eq("id", existingOrder.id);
      }

      // A refund issued directly in the Stripe dashboard bypasses the admin
      // /refund route entirely, so this is the only place that syncs it —
      // without it, order_payments stays payment_status='paid' forever and
      // keeps counting toward Cash Received in Full Detailed Accounting.
      if (existingOrder) {
        await syncOrderPaymentsRefundStatus(existingOrder.id, isPartial);

        // For a partial refund, the payment_status flip above only relabels
        // the original row — it doesn't reduce the amount that ledger-based
        // net revenue (lib/revenue.ts) sums. Record each actual Stripe
        // refund on this charge as its own negative ledger row, keyed by the
        // refund id so a redelivered webhook can never double-count it.
        if (isPartial) {
          const refundsList = (charge.refunds?.data ?? []) as Stripe.Refund[];
          for (const rf of refundsList) {
            if (!rf.id || rf.status !== "succeeded") continue;
            const { data: existingRefundRow } = await supabase
              .from("order_payments")
              .select("id")
              .eq("payment_provider", "stripe")
              .eq("provider_transaction_id", rf.id)
              .maybeSingle();
            if (existingRefundRow) continue;
            await supabase.from("order_payments").insert({
              order_id: existingOrder.id,
              payment_provider: "stripe",
              payment_type: "refund",
              provider_transaction_id: rf.id,
              amount_paid_usd: -(rf.amount / 100),
              currency: (rf.currency ?? charge.currency ?? "usd").toUpperCase(),
              payment_fee_usd: 0,
              net_received_usd: -(rf.amount / 100),
              payment_date: new Date((rf.created ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
              payment_status: "paid",
              notes: `Partial refund via Stripe (${rf.id})`,
            });
          }
        }
      }
    }
    return NextResponse.json({ received: true });
  }

  // ── payment_intent.canceled — either an admin-triggered release (already
  // handled synchronously by /api/admin/orders/[id]/release-authorization) or
  // a Stripe-side cancellation of an uncaptured authorization (most often the
  // authorization window expiring: cancellation_reason = "automatic").
  if (event.type === "payment_intent.canceled") {
    const pi = event.data.object as Stripe.PaymentIntent;
    // A held custom-sourcing deposit (no order): released on Stripe's side.
    if (await reconcileDepositPaymentIntent(pi)) return NextResponse.json({ received: true });
    // A held service request (polishing): flagged for the admin reminder.
    if (await reconcileServicePaymentIntent(pi)) return NextResponse.json({ received: true });
    const { data: existingOrder } = await supabase
      .from("orders")
      .select("id, order_number, capture_status")
      .eq("stripe_payment_intent_id", pi.id)
      .maybeSingle();

    if (existingOrder && (existingOrder.capture_status === "authorized" || existingOrder.capture_status === "authorization_pending")) {
      // Not already handled by the admin route. The authorization is gone, so
      // it can never be captured: flag it and release what the order held
      // (piece, store credit, coupon/referral). The customer is not emailed
      // automatically — the admin decides whether to reach out / re-request
      // payment from the order page.
      const expired = pi.cancellation_reason === "automatic" || pi.cancellation_reason === null;
      const { data: flipped } = await supabase
        .from("orders")
        .update({
          capture_status: expired ? "authorization_expired" : "authorization_canceled",
          latest_stripe_status: pi.status,
          order_status: "order_cancelled",
          cancellation_reason: expired ? "authorization_expired" : "authorization_canceled_on_stripe",
        })
        .eq("id", existingOrder.id)
        .in("capture_status", ["authorized", "authorization_pending"])
        .select("id")
        .maybeSingle();
      if (flipped) {
        await releaseOrderResources(existingOrder.id, {
          reason: `Order ${existingOrder.order_number ?? existingOrder.id} authorization ${expired ? "expired" : "cancelled"} on Stripe`,
          createdBy: "system",
        });
        console.info("[webhook] Authorization", expired ? "expired" : "cancelled", "for order", existingOrder.id, "— resources released");
      }
    }
    return NextResponse.json({ received: true });
  }

  // ── payment_intent.amount_capturable_updated — an authorization that was
  // still pending at checkout completion is now capturable.
  if (event.type === "payment_intent.amount_capturable_updated") {
    const pi = await stripe.paymentIntents.retrieve((event.data.object as Stripe.PaymentIntent).id, { expand: ["latest_charge"] });
    if (pi.status === "requires_capture") {
      const facts = authorizationFacts(pi);
      await supabase
        .from("orders")
        .update({
          capture_status: "authorized",
          latest_stripe_status: pi.status,
          authorized_amount: pi.amount_capturable,
          authorization_expires_at: facts.expiresAt,
          capture_payment_method: facts.paymentMethod,
        })
        .eq("stripe_payment_intent_id", pi.id)
        .eq("capture_status", "authorization_pending");
    }
    return NextResponse.json({ received: true });
  }

  // ── payment_intent.payment_failed — defensive: mark and log only, no email ───
  if (event.type === "payment_intent.payment_failed") {
    const pi = event.data.object as Stripe.PaymentIntent;
    const { data: existingOrder } = await supabase
      .from("orders")
      .select("id, capture_status")
      .eq("stripe_payment_intent_id", pi.id)
      .maybeSingle();

    if (existingOrder?.capture_status && existingOrder.capture_status !== "captured") {
      await supabase
        .from("orders")
        .update({ capture_status: "payment_failed", latest_stripe_status: pi.status })
        .eq("id", existingOrder.id);
      console.info("[webhook] Payment failed for order", existingOrder.id);
    }
    return NextResponse.json({ received: true });
  }

  // ── payment_intent.succeeded — reconciliation safety net for manual capture.
  // The admin capture-payment route already updates the order synchronously;
  // this only catches the rare case where that write didn't land (e.g. a
  // serverless timeout after the Stripe call succeeded). Idempotent no-op if
  // the order is already marked captured.
  if (event.type === "payment_intent.succeeded") {
    const pi = event.data.object as Stripe.PaymentIntent;
    // A held custom-sourcing deposit (no order): captured outside the admin route.
    if (await reconcileDepositPaymentIntent(pi)) return NextResponse.json({ received: true });
    const { data: existingOrder } = await supabase
      .from("orders")
      .select("id, order_number, capture_status")
      .eq("stripe_payment_intent_id", pi.id)
      .maybeSingle();

    if (existingOrder && existingOrder.capture_status && existingOrder.capture_status !== "captured") {
      const { data: updated } = await supabase
        .from("orders")
        .update({
          capture_status: "captured",
          captured_amount: pi.amount_received,
          captured_at: new Date().toISOString(),
          latest_stripe_status: pi.status,
          status: "paid",
          order_status: "order_confirmed",
        })
        .eq("id", existingOrder.id)
        .eq("capture_status", "authorized")
        .select("id")
        .maybeSingle();

      if (updated) {
        await createShipmentsForOrder(existingOrder.id, existingOrder.order_number ?? null);
        await onSourcingOrderCaptured(existingOrder.id).catch((err) =>
          console.error("[webhook] Sourcing request update failed (non-fatal):", err)
        );
        await recordOrderPayment({
          orderId: existingOrder.id,
          orderNumber: existingOrder.order_number ?? null,
          paymentIntentId: pi.id,
          amountTotalCents: pi.amount_received,
          currency: pi.currency,
          createdAtIso: new Date().toISOString(),
          notes: `Stripe manual capture (webhook reconciliation) ${pi.id}`,
        });
        console.info("[webhook] Reconciled capture for order", existingOrder.id, "via payment_intent.succeeded");
      }
    }
    return NextResponse.json({ received: true });
  }

  // ── checkout.session.expired ──────────────────────────────────────────────────
  if (event.type === "checkout.session.expired") {
    const expired = event.data.object as Stripe.Checkout.Session;
    const now = new Date().toISOString();

    if (expired.metadata?.is_sourcing_offer_checkout === "true") {
      // New structured offer checkout expired
      const offerId = expired.metadata.sourcing_checkout_offer_id;
      if (offerId) {
        const { data: offer } = await supabase
          .from("sourcing_checkout_offers")
          .select("id, sourcing_request_id, sourcing_attempt_option_id")
          .eq("id", offerId)
          .eq("status", "pending_checkout")
          .maybeSingle();
        if (offer) {
          await supabase.from("sourcing_checkout_offers")
            .update({ status: "expired", updated_at: now }).eq("id", offerId);
          await supabase.from("sourcing_attempt_options")
            .update({ status: "active", updated_at: now })
            .eq("id", offer.sourcing_attempt_option_id)
            .eq("status", "converted_to_checkout");
          await supabase.from("sourcing_requests")
            .update({ sourcing_status: "awaiting_response", updated_at: now })
            .eq("id", offer.sourcing_request_id)
            .eq("sourcing_status", "accepted_pending_checkout");
        }
      }
    } else if (expired.metadata?.is_sourcing_private_checkout === "true") {
      // Legacy private checkout
      const srcId = expired.metadata.sourcing_request_id;
      if (srcId) {
        await supabase
          .from("sourcing_requests")
          .update({ sourcing_status: "checkout_expired", updated_at: now })
          .eq("id", srcId)
          .eq("private_checkout_session_id", expired.id);
      }
    }

    // Release any store-credit reservation tied to this abandoned checkout —
    // otherwise the reserved balance stays locked until it self-expires.
    const storeCreditRef = expired.metadata?.store_credit_reservation_ref;
    if (storeCreditRef) {
      await releaseStoreCreditReservation(storeCreditRef);
    }

    // Free the pieces held for this hosted checkout.
    if (expired.metadata?.hold_ref) {
      await releaseHoldsForSession(expired.id);
    }

    return NextResponse.json({ received: true });
  }

  // ── checkout.session.async_payment_failed — a delayed authorization failed ──
  if (event.type === "checkout.session.async_payment_failed") {
    const failed = event.data.object as Stripe.Checkout.Session;
    const piId = typeof failed.payment_intent === "string" ? failed.payment_intent : failed.payment_intent?.id ?? null;
    if (piId) {
      const { data: o } = await supabase.from("orders").select("id, order_number").eq("stripe_payment_intent_id", piId).maybeSingle();
      if (o) {
        const { data: flipped } = await supabase
          .from("orders")
          .update({ capture_status: "payment_failed", order_status: "order_cancelled", cancellation_reason: "payment_failed" })
          .eq("id", o.id)
          .in("capture_status", ["authorized", "authorization_pending"])
          .select("id")
          .maybeSingle();
        if (flipped) await releaseOrderResources(o.id, { reason: `Order ${o.order_number ?? o.id} payment failed`, createdBy: "system" });
      }
    }
    if (failed.metadata?.hold_ref) await releaseHoldsForSession(failed.id);
    return NextResponse.json({ received: true });
  }

  if (event.type !== "checkout.session.completed") {
    return NextResponse.json({ received: true });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  // ── Route: sourcing deposit vs offer checkout vs legacy private checkout vs product order ──
  if (session.metadata?.is_reservation_deposit === "true") {
    return handleReservationDeposit(session, supabase);
  }

  if (session.metadata?.is_sourcing_deposit === "true") {
    return handleSourcingDeposit(session, supabase);
  }

  if (session.metadata?.is_sourcing_offer_checkout === "true") {
    return handleSourcingOfferCheckout(session, supabase);
  }

  if (session.metadata?.is_sourcing_private_checkout === "true") {
    return handleSourcingPrivateCheckout(session, supabase);
  }

  if (session.metadata?.is_livestream_checkout === "true") {
    return handleLivestreamCheckout(session, supabase);
  }

  // Service Requests (Restoration & Preservation, and any future service
  // line) — root-cause fix for order #1330-3268: this branch didn't exist,
  // so service checkouts fell into the generic product path below, which
  // expects cart-style items_N metadata that service checkouts never set,
  // and 400'd out before ever creating a durable record. The service_requests
  // row already exists (created before checkout, with its images validated)
  // — this only ever updates it, never creates one, so there's no metadata
  // shape to mismatch.
  if (session.metadata?.is_service_checkout === "true") {
    try {
      await handleServiceCheckoutCompleted(session);
    } catch (err) {
      console.error("[webhook/service] Failed to process service checkout completion:", err);
      return NextResponse.json({ error: "Failed to process service checkout." }, { status: 500 });
    }
    return NextResponse.json({ received: true });
  }

  // ── Resolve payment intent ID early (needed for idempotency + insert) ──────────
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null;

  // ── Idempotency: check by session_id OR payment_intent_id ────────────────────
  // The orders table has unique constraints on both columns. Checking only one
  // would miss cases where the production webhook already processed the same PI.
  const idempotencyFilter = paymentIntentId
    ? `stripe_session_id.eq.${session.id},stripe_payment_intent_id.eq.${paymentIntentId}`
    : `stripe_session_id.eq.${session.id}`;

  const { data: existing } = await supabase
    .from("orders")
    .select("id")
    .or(idempotencyFilter)
    .maybeSingle();

  if (existing) {
    console.info("[webhook] Already processed (order exists), skipping session", session.id);
    return NextResponse.json({ received: true });
  }

  // ── Parse items from metadata ─────────────────────────────────────────────────
  let metaItems: MetaItem[] = [];
  try {
    metaItems = decodeCheckoutItems(session.metadata);
  } catch {
    console.error("[webhook] Failed to parse metadata for session", session.id, session.metadata);
    return NextResponse.json({ error: "Invalid metadata." }, { status: 400 });
  }

  if (metaItems.length === 0) {
    console.error("[webhook] No items in metadata for session", session.id);
    return NextResponse.json({ error: "No items in metadata." }, { status: 400 });
  }

  // ── Parse discount metadata ───────────────────────────────────────────────────
  const discountMeta = decodeDiscountMeta(session.metadata);

  // ── Fetch product/option names for order_items snapshot ──────────────────────
  const productIds = [...new Set(metaItems.map((i) => i.productId))];
  const optionIds = metaItems.map((i) => i.optionId).filter(Boolean) as string[];

  const [productsResult, optionsResult] = await Promise.all([
    supabase.from("products").select("id, name").in("id", productIds),
    optionIds.length > 0
      ? supabase.from("product_options").select("id, label").in("id", optionIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const productNameMap = new Map(
    (productsResult.data ?? []).map((p) => [p.id, p.name as string])
  );
  const optionLabelMap = new Map(
    (optionsResult.data ?? []).map((o) => [o.id, o.label as string | null])
  );

  // COGS is snapshotted per line inside finalizeProductOrder from each
  // product's saved acquisition cost (lib/pricing/cost-snapshot.ts) — never
  // recomputed here from today's exchange rate.

  // ── Customer & address ────────────────────────────────────────────────────────
  // Prefer the email we stored in metadata (normalized, from our cart UI),
  // falling back to whatever Stripe collected.
  const metadataEmail = cleanText(session.metadata?.cust_email) ?? null;
  const stripeEmail = session.customer_details?.email ?? null;
  const customerEmail = metadataEmail ?? (stripeEmail ? normalizeEmail(stripeEmail) : null);
  const customerName = firstNonEmpty(
    session.customer_details?.name,
    session.customer_details?.individual_name,
    session.metadata?.ship_name,
    session.collected_information?.shipping_details?.name
  );
  const customerPhone = session.customer_details?.phone ?? null;
  const stripeCustomerId =
    typeof session.customer === "string" ? session.customer : null;

  // Prefer address from our metadata (collected pre-Stripe); fall back to Stripe-collected shipping.
  const metaAddrLine1 = cleanText(session.metadata?.ship_line1);
  const metaAddr = metaAddrLine1 ? {
    name: firstNonEmpty(session.metadata?.ship_name, session.customer_details?.name, session.customer_details?.individual_name),
    line1: metaAddrLine1,
    line2: cleanText(session.metadata?.ship_line2),
    city: cleanText(session.metadata?.ship_city),
    state: cleanText(session.metadata?.ship_state),
    postal: cleanText(session.metadata?.ship_postal),
    country: cleanText(session.metadata?.ship_country),
    // Already encrypted by the checkout route before it ever reached Stripe metadata.
    taxIdCiphertext: cleanText(session.metadata?.ship_tax_id_enc),
    taxIdLast4: cleanText(session.metadata?.ship_tax_id_last4),
  } : null;

  const stripeShipping = session.collected_information?.shipping_details ?? null;
  const resolvedAddr = metaAddr ?? (stripeShipping?.address ? {
    name: firstNonEmpty(stripeShipping.name, session.customer_details?.name, session.customer_details?.individual_name),
    line1: cleanText(stripeShipping.address.line1),
    line2: cleanText(stripeShipping.address.line2),
    city: cleanText(stripeShipping.address.city),
    state: cleanText(stripeShipping.address.state),
    postal: cleanText(stripeShipping.address.postal_code),
    country: cleanText(stripeShipping.address.country),
    // Hosted checkout: the customs tax ID was collected (and encrypted) on
    // our cart page; the address itself came from Stripe.
    taxIdCiphertext: cleanText(session.metadata?.ship_tax_id_enc),
    taxIdLast4: cleanText(session.metadata?.ship_tax_id_last4),
  } : null);

  const resolvedCustomerName =
    customerName ??
    firstNonEmpty(resolvedAddr?.name, session.metadata?.ship_name);

  // Customer upsert, marketing opt-in, paid-order-count tracking, address
  // save, and order number generation all now happen inside
  // finalizeProductOrder (lib/orders.ts) — shared with the zero-balance
  // (store-credit-only) checkout path. Only Stripe-session-specific data
  // (fee breakdown from line items, manual-capture PI lookup below) stays
  // here as adapter logic.

  // ── Fetch Stripe line items to extract shipping + fee breakdown ──────────────
  let feeBreakdown: Record<string, number | string> | null = null;
  try {
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 20 });
    let shippingCents  = 0;
    let insuranceCents = 0;
    let txFeeCents     = 0;
    let taxLineCents   = 0;
    const discountCents = discountMeta?.amountCents ?? 0;

    for (const li of lineItems.data) {
      // Always trim — Stripe description whitespace is inconsistent
      const name = (li.description ?? "").trim();
      // Pre-coupon amount, as Stripe's line item records it. The one checkout
      // coupon carries discount, sourcing credit, deposit AND store credit, and
      // Stripe spreads it over every line; amount_total would shrink the fee,
      // insurance and tax by credits recorded separately on the order. Same
      // convention as the sales report (lib/sales-report/stripe-parse.ts).
      const amount = li.amount_subtotal ?? li.amount_total ?? 0;
      // Check insurance BEFORE generic shipping (both start with "Shipping")
      if (name.startsWith("Shipping Insurance")) {
        insuranceCents += amount;
      } else if (name.startsWith("Shipping") || name.startsWith("Priority Sourcing")) {
        shippingCents += amount;
      } else if (name.toLowerCase().includes("sales tax") || name === "Tax") {
        // Includes "Washington State Sales Tax" — previously missed by an
        // exact "Sales Tax" match (see lib/sales-report/stripe-parse.ts).
        taxLineCents += amount;
      } else if (name.startsWith("Transaction Fee") || name.startsWith("Installment Fee")) {
        txFeeCents += amount;
      }
    }

    // Hosted checkout: shipping is a Checkout shipping option, not a line item.
    if (session.shipping_cost) {
      shippingCents += session.shipping_cost.amount_subtotal ?? 0;
    }

    // Tax: prefer custom "Sales Tax" line item; fall back to Stripe Tax (total_details)
    const stripeTaxCents = session.total_details?.amount_tax ?? 0;
    const finalTaxCents  = taxLineCents > 0 ? taxLineCents : stripeTaxCents;

    const fees: Record<string, number | string> = {};
    if (shippingCents  > 0) fees.shipping  = shippingCents  / 100;
    if (insuranceCents > 0) fees.insurance = insuranceCents / 100;
    if (txFeeCents     > 0) {
      const isBnpl = session.metadata?.payment_method === "bnpl";
      fees[isBnpl ? "bnpl" : "paypal"] = txFeeCents / 100;
    }
    if (discountCents  > 0) fees.discount  = discountCents  / 100;
    if (finalTaxCents  > 0) fees.tax       = finalTaxCents  / 100;
    if (session.shipping_cost?.shipping_rate) {
      try {
        const rateId = typeof session.shipping_cost.shipping_rate === "string" ? session.shipping_cost.shipping_rate : session.shipping_cost.shipping_rate.id;
        const rate = await stripe.shippingRates.retrieve(rateId);
        fees.shipping_method = rate.display_name ?? "Shipping";
      } catch { /* display only */ }
    }
    if (Object.keys(fees).length > 0) feeBreakdown = fees;
  } catch (err) {
    console.error("[webhook] Failed to fetch line items for fee breakdown (non-fatal):", err);
  }

  const shippingInsuranceAccepted = session.metadata?.ins_accepted === "1";
  const shippingInsuranceDeclinedAcknowledged = session.metadata?.ins_declined_ack === "1";

  // Every product checkout uses Stripe manual capture — the checkout routes
  // flag this via metadata.capture_mode. At checkout.session.completed the
  // payment is only AUTHORIZED: session.payment_status is "unpaid" until an
  // admin captures it, so the order must NOT be treated as paid, fulfilled or
  // revenue yet. The PaymentIntent's real status is checked here rather than
  // trusting the session.
  let isManualCapture = session.metadata?.capture_mode === "manual";
  let paymentIsPaid = session.payment_status === "paid";
  let capturePaymentMethod: string | null = null;
  let latestStripeStatus: string | null = null;
  let authorizationExpiresAt: string | null = null;
  let authorizationExpiresAtSource: "stripe" | "estimated" | null = null;
  let authorizationPending = false;
  if (isManualCapture && paymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
      latestStripeStatus = pi.status;
      const facts = authorizationFacts(pi);
      capturePaymentMethod = facts.paymentMethod;
      authorizationExpiresAt = facts.expiresAt;
      authorizationExpiresAtSource = facts.source;
      if (pi.status === "succeeded") {
        // Should never happen with manual capture — but if Stripe did capture,
        // record the order as paid rather than pretending it's an authorization.
        console.warn("[webhook] PaymentIntent already captured at checkout completion:", pi.id);
        isManualCapture = false;
        paymentIsPaid = true;
      } else if (pi.status !== "requires_capture") {
        authorizationPending = true; // e.g. processing — flipped by amount_capturable_updated
      }
    } catch (err) {
      console.error("[webhook] Failed to retrieve PaymentIntent for manual-capture order (non-fatal):", err);
    }
  }
  if (isManualCapture && !authorizationExpiresAt) {
    // Fallback estimate when the PaymentIntent couldn't be read.
    const days = capturePaymentMethod && capturePaymentMethod in MANUAL_CAPTURE_WINDOW_DAYS
      ? MANUAL_CAPTURE_WINDOW_DAYS[capturePaymentMethod as keyof typeof MANUAL_CAPTURE_WINDOW_DAYS]
      : 7;
    authorizationExpiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    authorizationExpiresAtSource = "estimated";
  }

  // ── Store credit metadata (new payment method — never mixed into discountMeta) ─
  const storeCreditId = session.metadata?.store_credit_id ?? null;
  const storeCreditReservationRef = session.metadata?.store_credit_reservation_ref ?? null;
  const storeCreditUsedCents = session.metadata?.store_credit_applied_cents
    ? parseInt(session.metadata.store_credit_applied_cents, 10)
    : 0;
  const sourcingCreditAppliedCents = session.metadata?.sourcing_credit_applied_cents
    ? parseInt(session.metadata.sourcing_credit_applied_cents, 10)
    : 0;

  // ── Reservation deposit metadata ──────────────────────────────────────────────
  const reservationId = session.metadata?.reservation_id ?? null;
  const reservationDepositCreditCents = session.metadata?.reservation_deposit_credit_cents
    ? parseInt(session.metadata.reservation_deposit_credit_cents, 10)
    : 0;

  // orders.amount_total must be the TRUE full sale price. session.amount_total
  // is net of EVERY coupon folded into the Stripe session — including store
  // credit and reservation deposits, neither of which is a real discount (both
  // are cash already collected/credited toward this same sale via a separate
  // mechanism). Add both back so amount_total, gross_sales, and Cash Received
  // all reflect the actual sale value, not just what Stripe charged today.
  const amountTotalCents = (session.amount_total ?? 0) + storeCreditUsedCents + reservationDepositCreditCents;

  const result = await finalizeProductOrder({
    stripeSessionId: session.id,
    stripePaymentIntentId: paymentIntentId,
    stripeCustomerId,
    amountTotalCents,
    currency: session.currency ?? "usd",
    paymentIsPaid,
    customerEmail,
    resolvedCustomerName,
    customerPhone,
    resolvedAddr,
    metaItems,
    productNameMap,
    optionLabelMap,
    feeBreakdown,
    discountMeta,
    shippingInsuranceAccepted,
    shippingInsuranceDeclinedAcknowledged,
    merchandiseSubtotalCents: Math.round(metaItems.reduce((s, i) => s + i.price, 0) * 100),
    isManualCapture,
    capturePaymentMethod,
    latestStripeStatus,
    authorizationExpiresAt,
    authorizationExpiresAtSource,
    checkoutFlow: session.metadata?.checkout_flow ?? "legacy",
    sourcingRequestId: session.metadata?.sourcing_request_id ?? null,
    sourcingCreditAppliedCents,
    storeCreditId,
    storeCreditUsedCents,
    storeCreditReservationRef,
    // What Stripe actually charged this session — unlike amountTotalCents
    // above, this is NOT grossed back up, since it's specifically meant to
    // represent the real Stripe transaction amount (used for refund safety).
    stripeAmountCents: session.amount_total ?? 0,
    reservationId,
    reservationDepositCreditCents,
  });

  // The piece is now marked sold by the order (its reservation while the
  // order awaits approval), so the short checkout hold can go.
  if (session.metadata?.hold_ref) await releaseHoldsForSession(session.id);

  if (!result) {
    // Duplicate delivery of an already-processed event — finalizeProductOrder
    // already handled the idempotent markItemsAsSold no-op.
    return NextResponse.json({ received: true });
  }

  // Signed-in checkout: associate the order with the account that placed it
  // (additive; non-fatal; never alters amounts, status or capture).
  await recordPlacedByCustomer(result.orderId, session.metadata?.[ACCOUNT_METADATA_KEY]);

  if (authorizationPending) {
    await supabase
      .from("orders")
      .update({ capture_status: "authorization_pending" })
      .eq("id", result.orderId)
      .eq("capture_status", "authorized");
  }

  return NextResponse.json({ received: true });
}

// ── Livestream checkout handler ───────────────────────────────────────────────
async function handleLivestreamCheckout(
  session: Stripe.Checkout.Session,
  supabase: typeof supabaseAdmin
): Promise<NextResponse> {
  const itemId = session.metadata?.livestream_item_id;
  if (!itemId) {
    console.error("[webhook/livestream] Missing livestream_item_id", session.id);
    return NextResponse.json({ error: "Missing livestream_item_id." }, { status: 400 });
  }

  const { data: item } = await supabase
    .from("livestream_items")
    .select("*, livestream:livestreams(title)")
    .eq("id", itemId)
    .maybeSingle();

  if (!item) {
    console.error("[webhook/livestream] Item not found:", itemId);
    return NextResponse.json({ error: "Livestream item not found." }, { status: 404 });
  }

  if (item.status === "paid") {
    return NextResponse.json({ received: true }); // idempotent
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as { id?: string } | null)?.id ?? null;

  const customerEmail = session.customer_details?.email ?? null;
  const customerName = session.customer_details?.name ?? session.collected_information?.shipping_details?.name ?? null;
  const customerPhone = session.customer_details?.phone ?? null;
  const stripeCustomerId = typeof session.customer === "string" ? session.customer : null;
  const now = new Date().toISOString();

  // Livestream checkouts created before manual capture was introduced were
  // charged immediately; newer ones are only authorized (24h change-of-mind window).
  const isManualCapture = session.metadata?.capture_mode === "manual";
  let capturePaymentMethod: string | null = null;
  let latestStripeStatus: string | null = null;
  if (isManualCapture && paymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
      capturePaymentMethod = pi.payment_method_types?.[0] ?? null;
      latestStripeStatus = pi.status;
    } catch (err) {
      console.error("[webhook/livestream] Failed to retrieve PaymentIntent (non-fatal):", err);
    }
  }
  const captureWindowDays = capturePaymentMethod && capturePaymentMethod in MANUAL_CAPTURE_WINDOW_DAYS
    ? MANUAL_CAPTURE_WINDOW_DAYS[capturePaymentMethod as keyof typeof MANUAL_CAPTURE_WINDOW_DAYS]
    : 7;
  const authorizationExpiresAt = new Date(Date.now() + captureWindowDays * 24 * 60 * 60 * 1000).toISOString();

  // Upsert customer
  let customerId: string | null = null;
  if (customerEmail && customerName) {
    try {
      customerId = await upsertCustomer({ name: customerName, email: customerEmail, phone: customerPhone, stripeCustomerId });
    } catch { /* non-fatal */ }
  }

  // Save shipping address
  let shippingAddressId: string | null = null;
  const stripeShipping = session.collected_information?.shipping_details ?? null;
  if (customerId && stripeShipping?.address?.line1) {
    try {
      shippingAddressId = await saveShippingAddress({
        customerId,
        recipientName: stripeShipping.name ?? null,
        line1: stripeShipping.address.line1,
        line2: stripeShipping.address.line2 ?? null,
        city: stripeShipping.address.city ?? "",
        state: stripeShipping.address.state ?? "",
        postal: stripeShipping.address.postal_code ?? "",
        country: stripeShipping.address.country ?? "",
      });
    } catch { /* non-fatal */ }
  }

  // Shipping / fee / tax breakdown from the line items the buyer was actually
  // charged, so the tracking page and admin show how the total adds up
  let feeBreakdown: Record<string, number> | null = null;
  try {
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 20 });
    const fees: Record<string, number> = {};
    for (const li of lineItems.data) {
      const name = (li.description ?? "").trim();
      const amount = (li.amount_total ?? 0) / 100;
      if (name === "Shipping") fees.shipping = (fees.shipping ?? 0) + amount;
      else if (name.startsWith("Transaction Fee")) fees.paypal = (fees.paypal ?? 0) + amount;
      else if (name.includes("Sales Tax")) fees.tax = (fees.tax ?? 0) + amount;
    }
    if (Object.keys(fees).length > 0) feeBreakdown = fees;
  } catch (err) {
    console.error("[webhook/livestream] Failed to fetch line items for fee breakdown (non-fatal):", err);
  }

  // Generate order number
  let orderNumber: string | null = null;
  try { orderNumber = await generateOrderNumber(); } catch { /* non-fatal */ }

  // Create order
  const { data: order, error: orderErr } = await supabase
    .from("orders")
    .insert({
      stripe_session_id: session.id,
      stripe_payment_intent_id: paymentIntentId,
      stripe_customer_id: stripeCustomerId,
      order_number: orderNumber,
      customer_id: customerId,
      customer_email: customerEmail,
      customer_name: customerName,
      customer_phone_snapshot: customerPhone,
      amount_total: session.amount_total ?? null,
      currency: session.currency ?? "usd",
      status: isManualCapture ? "unpaid" : "paid",
      order_status: "order_confirmed",
      source: "livestream",
      shipping_address_id: shippingAddressId,
      fee_breakdown: feeBreakdown,
      merchandise_subtotal_cents: Math.round((item.checkout_price ?? item.price) * 100),
      stripe_amount_cents: session.amount_total ?? 0,
      ...(isManualCapture ? {
        capture_status: "authorized",
        authorized_amount: session.amount_total ?? 0,
        authorized_at: now,
        authorization_expires_at: authorizationExpiresAt,
        latest_stripe_status: latestStripeStatus ?? "requires_capture",
        capture_payment_method: capturePaymentMethod,
      } : {}),
      notes: `Livestream item ${item.code} — buyer @${item.buyer_handle}`,
    })
    .select("id")
    .single();

  if (orderErr || !order) {
    if ((orderErr as { code?: string })?.code === "23505") {
      return NextResponse.json({ received: true });
    }
    console.error("[webhook/livestream] Failed to create order:", orderErr);
    return NextResponse.json({ error: "Failed to create order." }, { status: 500 });
  }

  // Create order item (with the pricing snapshot; a negotiated price below
  // the listing is treated as a merchandise discount)
  const livestreamLine = {
    order_id: order.id,
    product_id: item.product_id ?? null,
    product_name: item.title_snapshot,
    price_usd: item.checkout_price ?? item.price,
    quantity: 1,
    line_total: item.checkout_price ?? item.price,
    inventory_type: "available_now",
  };
  const [livestreamPricing] = await snapshotLinePricing(
    supabase as never,
    [{ productId: item.product_id ?? null, unitPriceCents: Math.round(Number(item.checkout_price ?? item.price) * 100) }],
    0
  );
  const { error: lsItemErr } = await supabase.from("order_items").insert({ ...livestreamLine, ...(livestreamPricing ?? {}) });
  if (lsItemErr) await supabase.from("order_items").insert(livestreamLine);

  // Record payment — manual-capture orders are recorded by the admin capture route
  if (!isManualCapture && paymentIntentId && session.amount_total) {
    try {
      const { data: existingPayment } = await supabase
        .from("order_payments")
        .select("id")
        .eq("payment_provider", "stripe")
        .eq("provider_transaction_id", paymentIntentId)
        .maybeSingle();

      if (!existingPayment) {
        await supabase.from("order_payments").insert({
          order_id: order.id,
          bbj_order_code: orderNumber,
          payment_provider: "stripe",
          payment_type: "checkout",
          provider_transaction_id: paymentIntentId,
          amount_paid_usd: session.amount_total / 100,
          currency: (session.currency ?? "usd").toUpperCase(),
          payment_date: new Date(session.created * 1000).toISOString(),
          payment_status: "paid",
          notes: `Livestream checkout ${session.id}`,
        });
      }
    } catch { /* non-fatal */ }
  }

  // Mark item paid
  await supabase.from("livestream_items").update({
    status: "paid",
    checkout_active: false,
    order_id: order.id,
    updated_at: now,
  }).eq("id", itemId);

  // Mark linked product sold
  if (item.product_id) {
    await supabase.from("products").update({
      status: "sold",
      reserved_until: null,
      reserved_for_handle: null,
      reserved_livestream_item_id: null,
    }).eq("id", item.product_id);
  }

  // Log event
  await supabase.from("livestream_item_events").insert({
    livestream_item_id: itemId,
    event_type: "paid",
    message: isManualCapture
      ? `Payment authorized — order ${orderNumber ?? order.id} (capture after 24h cancellation window)`
      : `Payment received — order ${orderNumber ?? order.id}`,
    buyer_handle: item.buyer_handle,
    metadata: { order_id: order.id, order_number: orderNumber, session_id: session.id },
    created_by: "system",
  });

  // Order placed email — BCC'd to the shop, which doubles as the admin notification
  if (orderNumber && customerEmail) {
    try {
      await sendLivestreamOrderPlacedEmail({
        orderNumber,
        itemCode: item.code,
        customerName: customerName ?? "",
        customerEmail,
        amountCents: session.amount_total ?? 0,
        isAuthorization: isManualCapture,
        items: await fetchEmailItems(order.id),
        shippingAddress: stripeShipping?.address?.line1 ? {
          name: stripeShipping.name ?? null,
          line1: stripeShipping.address.line1,
          line2: stripeShipping.address.line2 ?? null,
          city: stripeShipping.address.city ?? null,
          state: stripeShipping.address.state ?? null,
          postal: stripeShipping.address.postal_code ?? null,
          country: stripeShipping.address.country ?? null,
        } : null,
      });
    } catch (err) {
      console.error("[webhook/livestream] Order placed email failed (non-fatal):", err);
    }
  }

  // Revalidate cache
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com").replace(/\/$/, "");
  const secret = process.env.REVALIDATE_SECRET;
  if (secret) {
    await fetch(`${siteUrl}/api/revalidate?secret=${secret}`, { method: "POST" }).catch(() => {});
  }

  console.info("[webhook/livestream] Order created", order.id, "for livestream item", itemId);
  return NextResponse.json({ received: true });
}

// ── Sourcing offer checkout handler (new structured flow) ────────────────────
async function handleSourcingOfferCheckout(
  session: Stripe.Checkout.Session,
  supabase: typeof supabaseAdmin
): Promise<NextResponse> {
  const offerId = session.metadata?.sourcing_checkout_offer_id;
  if (!offerId) {
    console.error("[webhook/offer] Missing sourcing_checkout_offer_id", session.id);
    return NextResponse.json({ error: "Missing offer ID." }, { status: 400 });
  }

  // Idempotency: check if offer already paid
  const { data: offer } = await supabase
    .from("sourcing_checkout_offers")
    .select("id, status, sourcing_request_id, sourcing_attempt_id, sourcing_attempt_option_id, sourcing_credit_applied_cents, customer_email, title_snapshot, price_cents")
    .eq("id", offerId)
    .maybeSingle();

  if (!offer) {
    console.error("[webhook/offer] Offer not found:", offerId);
    return NextResponse.json({ error: "Offer not found." }, { status: 404 });
  }
  if (offer.status === "paid") {
    return NextResponse.json({ received: true }); // idempotent
  }

  // Authorization hold: record a held order; the sourcing records settle when
  // the admin captures or releases it (lib/sourcing-orders.ts).
  if (session.metadata?.capture_mode === "manual") {
    try {
      const { orderNumber } = await createSourcingOrder({
        kind: "offer",
        session,
        sourcingRequestId: offer.sourcing_request_id,
        offerId: offer.id,
        itemName: offer.title_snapshot,
        itemPriceCents: offer.price_cents,
        sourcingCreditAppliedCents: parseInt(session.metadata?.sourcing_credit_applied_cents ?? "0", 10) || 0,
        fallbackEmail: offer.customer_email,
      });
      console.info("[webhook/offer] Offer", offerId, "authorized as order", orderNumber);
    } catch (err) {
      console.error("[webhook/offer] Failed to create held order for offer", offerId, err);
      return NextResponse.json({ error: "Failed to record sourcing order." }, { status: 500 });
    }
    return NextResponse.json({ received: true });
  }

  const now = new Date().toISOString();
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as { id?: string } | null)?.id ?? null;

  // Mark offer paid
  await supabase.from("sourcing_checkout_offers").update({
    status: "paid",
    stripe_payment_intent_id: paymentIntentId,
    paid_at: now,
    updated_at: now,
  }).eq("id", offerId);

  // Mark option paid
  await supabase.from("sourcing_attempt_options").update({
    status: "paid", updated_at: now,
  }).eq("id", offer.sourcing_attempt_option_id);

  // Mark attempt accepted
  await supabase.from("sourcing_attempts").update({
    status: "accepted", updated_at: now,
  }).eq("id", offer.sourcing_attempt_id);

  // Mark request fulfilled
  await supabase.from("sourcing_requests").update({
    sourcing_status: "fulfilled", updated_at: now,
  }).eq("id", offer.sourcing_request_id);

  // Consume credit (idempotent via unique on checkout_session_id + event_type)
  const appliedCents = offer.sourcing_credit_applied_cents ?? 0;
  if (appliedCents > 0) {
    const { data: existingLedger } = await supabase
      .from("sourcing_credit_ledger")
      .select("id")
      .eq("checkout_session_id", session.id)
      .eq("event_type", "credit_consumed")
      .maybeSingle();

    if (!existingLedger) {
      const { data: srcReq } = await supabase
        .from("sourcing_requests")
        .select("customer_email, user_id")
        .eq("id", offer.sourcing_request_id)
        .maybeSingle();

      if (srcReq) {
        await supabase.from("sourcing_credit_ledger").insert({
          sourcing_request_id:        offer.sourcing_request_id,
          customer_email:             srcReq.customer_email,
          user_id:                    srcReq.user_id ?? null,
          event_type:                 "credit_consumed",
          amount_cents:               appliedCents,
          currency:                   "usd",
          checkout_session_id:        session.id,
          sourcing_checkout_offer_id: offerId,
          notes:                      `Applied via offer checkout ${offerId}`,
        });
      }
    }
  }

  console.info("[webhook/offer] Fulfilled offer", offerId, "— credit applied:", appliedCents);
  return NextResponse.json({ received: true });
}

// ── Sourcing private checkout handler ─────────────────────────────────────────
// Called when a customer pays via the admin-generated private checkout link.
async function handleSourcingPrivateCheckout(
  session: Stripe.Checkout.Session,
  supabase: typeof supabaseAdmin
): Promise<NextResponse> {
  const sourcingRequestId = session.metadata?.sourcing_request_id;
  const appliedCentsStr   = session.metadata?.sourcing_credit_applied_cents;

  if (!sourcingRequestId) {
    console.error("[webhook/sourcing-private] Missing sourcing_request_id", session.id);
    return NextResponse.json({ error: "Missing sourcing_request_id." }, { status: 400 });
  }

  // Authorization hold: record a held order (lib/sourcing-orders.ts).
  if (session.metadata?.capture_mode === "manual") {
    try {
      const { orderNumber } = await createSourcingOrder({
        kind: "private_link",
        session,
        sourcingRequestId,
        itemName: session.metadata?.item_name ?? "Custom sourced piece",
        itemPriceCents: parseInt(session.metadata?.item_price_cents ?? "0", 10) || 0,
        sourcingCreditAppliedCents: appliedCentsStr ? parseInt(appliedCentsStr, 10) || 0 : 0,
      });
      console.info("[webhook/sourcing-private] Request", sourcingRequestId, "authorized as order", orderNumber);
    } catch (err) {
      console.error("[webhook/sourcing-private] Failed to create held order for request", sourcingRequestId, err);
      return NextResponse.json({ error: "Failed to record sourcing order." }, { status: 500 });
    }
    return NextResponse.json({ received: true });
  }

  // Idempotency: check existing ledger row for this session
  const { data: existingLedger } = await supabase
    .from("sourcing_credit_ledger")
    .select("id")
    .eq("checkout_session_id", session.id)
    .eq("event_type", "credit_consumed")
    .maybeSingle();

  if (existingLedger) {
    return NextResponse.json({ received: true });
  }

  const { data: sourcingReq } = await supabase
    .from("sourcing_requests")
    .select("id, customer_email, user_id, payment_status")
    .eq("id", sourcingRequestId)
    .maybeSingle();

  if (!sourcingReq || sourcingReq.payment_status !== "paid") {
    console.error("[webhook/sourcing-private] Sourcing request not found or not paid:", sourcingRequestId);
    return NextResponse.json({ error: "Sourcing request invalid." }, { status: 400 });
  }

  const appliedCents = appliedCentsStr ? parseInt(appliedCentsStr, 10) : 0;
  const now = new Date().toISOString();

  if (appliedCents > 0) {
    await supabase.from("sourcing_credit_ledger").insert({
      sourcing_request_id:  sourcingRequestId,
      customer_email:       sourcingReq.customer_email,
      user_id:              sourcingReq.user_id ?? null,
      event_type:           "credit_consumed",
      amount_cents:         appliedCents,
      currency:             "usd",
      checkout_session_id:  session.id,
      notes:                `Applied via private checkout ${session.id}`,
    });
  }

  // Mark the request fulfilled
  await supabase
    .from("sourcing_requests")
    .update({
      sourcing_status: "fulfilled",
      updated_at:      now,
    })
    .eq("id", sourcingRequestId);

  console.info("[webhook/sourcing-private] Fulfilled request", sourcingRequestId, "— credit applied:", appliedCents);
  return NextResponse.json({ received: true });
}

// ── Reservation deposit handler ─────────────────────────────────────────────────
// Each Stripe session here is ONE installment — a reservation can have any
// number of these. Idempotency is per-session (unique index on
// reservation_deposit_payments.stripe_checkout_session_id), not a single
// reservation-level flag, so a 2nd or 3rd installment is never silently
// dropped just because an earlier one was already recorded.
async function handleReservationDeposit(
  session: Stripe.Checkout.Session,
  supabase: typeof supabaseAdmin
): Promise<NextResponse> {
  const reservationId = session.metadata?.reservation_id;
  if (!reservationId) {
    console.error("[webhook/reservation] Missing reservation_id in metadata", session.id);
    return NextResponse.json({ error: "Missing reservation_id." }, { status: 400 });
  }

  const { data: reservation } = await supabase
    .from("product_reservations")
    .select("id")
    .eq("id", reservationId)
    .maybeSingle();

  if (!reservation) {
    console.error("[webhook/reservation] Reservation not found:", reservationId);
    return NextResponse.json({ error: "Reservation not found." }, { status: 404 });
  }

  const { data: existing } = await supabase
    .from("reservation_deposit_payments")
    .select("id")
    .eq("stripe_checkout_session_id", session.id)
    .maybeSingle();

  if (existing) {
    return NextResponse.json({ received: true });
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as { id?: string } | null)?.id ?? null;

  const { error: insertError } = await supabase.from("reservation_deposit_payments").insert({
    reservation_id: reservationId,
    amount_usd: (session.amount_total ?? 0) / 100,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId,
    paid_at: new Date(session.created * 1000).toISOString(),
  });

  if (insertError) {
    // Unique-index violation means a concurrent delivery already recorded this
    // session — that's success, not a failure to report to Stripe.
    if ((insertError as { code?: string }).code === "23505") {
      return NextResponse.json({ received: true });
    }
    console.error("[webhook/reservation] Failed to record deposit payment:", insertError);
    return NextResponse.json({ error: "Failed to record deposit." }, { status: 500 });
  }

  console.info("[webhook/reservation] Deposit installment recorded for reservation", reservationId);
  return NextResponse.json({ received: true });
}

async function handleSourcingDeposit(
  session: Stripe.Checkout.Session,
  supabase: typeof supabaseAdmin
): Promise<NextResponse> {
  const sourcingRequestId = session.metadata?.sourcing_request_id;
  if (!sourcingRequestId) {
    console.error("[webhook/sourcing] Missing sourcing_request_id in metadata", session.id);
    return NextResponse.json({ error: "Missing sourcing_request_id." }, { status: 400 });
  }

  // Idempotency: check if already processed
  const { data: existing } = await supabase
    .from("sourcing_requests")
    .select("id, payment_status, deposit_amount_cents, customer_email, user_id")
    .eq("id", sourcingRequestId)
    .maybeSingle();

  if (!existing) {
    console.error("[webhook/sourcing] sourcing_request not found:", sourcingRequestId);
    return NextResponse.json({ error: "Sourcing request not found." }, { status: 404 });
  }

  if (existing.payment_status === "paid") {
    // Already processed — idempotent no-op
    return NextResponse.json({ received: true });
  }

  // Authorization hold: the deposit is captured (and the credit created) when
  // an admin takes the request on (lib/sourcing-deposits.ts).
  if (session.metadata?.capture_mode === "manual") {
    await recordDepositAuthorization(session, sourcingRequestId);
    return NextResponse.json({ received: true });
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as { id?: string } | null)?.id ?? null;

  const now = new Date().toISOString();
  const creditExpiresAt = new Date(
    Date.now() + CREDIT_VALIDITY_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  // Mark as paid
  await supabase
    .from("sourcing_requests")
    .update({
      payment_status:          "paid",
      stripe_payment_intent_id: paymentIntentId,
      paid_at:                 now,
      credit_expires_at:       creditExpiresAt,
      updated_at:              now,
    })
    .eq("id", sourcingRequestId);

  // Create credit_created ledger entry (idempotent: unique on sourcing_request_id + event_type + checkout_session_id)
  const { data: existingLedger } = await supabase
    .from("sourcing_credit_ledger")
    .select("id")
    .eq("sourcing_request_id", sourcingRequestId)
    .eq("event_type", "credit_created")
    .maybeSingle();

  if (!existingLedger) {
    await supabase.from("sourcing_credit_ledger").insert({
      sourcing_request_id:  sourcingRequestId,
      customer_email:       existing.customer_email,
      user_id:              existing.user_id ?? null,
      event_type:           "credit_created",
      amount_cents:         existing.deposit_amount_cents,
      currency:             "usd",
      checkout_session_id:  session.id,
      notes:                `Deposit paid via Stripe session ${session.id}`,
    });
  }

  // Fetch public_token to include in confirmation email
  const { data: updated } = await supabase
    .from("sourcing_requests")
    .select("public_token, customer_name, category, request_type, deposit_amount_cents")
    .eq("id", sourcingRequestId)
    .maybeSingle();

  if (updated?.public_token) {
    sendDepositConfirmationEmail({
      customerName:  updated.customer_name,
      customerEmail: existing.customer_email,
      publicToken:   updated.public_token,
      category:      updated.category,
      requestType:   updated.request_type,
      depositCents:  updated.deposit_amount_cents,
    }).catch(() => {});
  }

  console.info("[webhook/sourcing] Deposit confirmed for", sourcingRequestId, "— credit:", existing.deposit_amount_cents);
  return NextResponse.json({ received: true });
}
