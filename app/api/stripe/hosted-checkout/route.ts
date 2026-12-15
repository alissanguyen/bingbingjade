/**
 * POST /api/stripe/hosted-checkout — simplified checkout (Stripe-hosted).
 *
 * The cart sends only: items, destination country, a per-browser hold
 * reference, and — optionally — a discount/referral code, a store-credit
 * code, an email (only needed for store credit or email-linked rewards), and
 * a customs tax ID (only for countries that require one).
 *
 * Stripe Checkout then collects email, name, shipping/billing address and
 * payment, shows Apple Pay / Google Pay / Link / eligible BNPL, computes sales
 * tax (Stripe Tax, destination-based) and AUTHORIZES the payment with
 * capture_method = manual. Nothing is captured until an admin approves the
 * order (/api/admin/orders/[id]/capture-payment).
 *
 * Every amount is computed here from the database; client prices, discount
 * amounts and balances are never trusted. No transaction fee or insurance
 * line is added — listing prices already include internal buffers for new
 * products, and legacy listings keep their prices (grandfathered).
 *
 * Two cases need the shipping address before Stripe (the only time the cart
 * shows an address form):
 *   - store credit applied, and
 *   - a reservation deposit is being credited.
 * Both are payments, not discounts, so they must not shrink the sales-tax
 * base the way a Stripe coupon would under automatic tax. For these the
 * route computes WA tax itself on the pre-credit amount (the proven legacy
 * path, tax_calculation_id kept for DOR reports) and Stripe does not collect
 * the address again. If store credit covers everything, the order is
 * created directly through the existing zero-balance path — no Stripe
 * authorization at all.
 *
 * The legacy custom-form route (/api/stripe/checkout) is untouched and still
 * served when NEXT_PUBLIC_CHECKOUT_FLOW is not "hosted" — the rollback path.
 */

import { adminPasswordMatches } from "@/lib/staff-session";
import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { encodeCheckoutItems, encodeDiscountMeta } from "@/lib/stripe-metadata";
import { validateDiscount, normalizeEmail } from "@/lib/discount";
import { validateStoreCredit, reserveStoreCredit, releaseStoreCreditReservation } from "@/lib/store-credit";
import { requiresTaxId, encryptTaxId, taxIdLast4 } from "@/lib/tax-id";
import { getDepositTotalCents } from "@/lib/reservations";
import { finalizeProductOrder } from "@/lib/orders";
import { accountMetadata, recordPlacedByCustomer, signedInCustomerIdForCheckout } from "@/lib/customer-platform/order-association";
import { hostedPaymentMethodTypes } from "@/lib/checkout/payment-methods";
import { priceCart, checkCodeStacking, campaignMetadata } from "@/lib/checkout/cart-pricing";
import { buildShippingOptions, isSupportedCountry, standardShippingCents, PRODUCT_TAX_CODE, SHIPPING_TAX_CODE } from "@/lib/checkout/hosted-shipping";
import { claimCheckoutHolds, attachSessionToHolds, releaseHoldsForRef, isValidHoldRef } from "@/lib/checkout/holds";
import { allocateProportionally } from "@/lib/checkout/allocate";
import type { CartItem } from "@/types/cart";

export const runtime = "nodejs";

const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com").replace(/\/$/, "");
/** Stripe's minimum Checkout Session lifetime is 30 minutes. */
const SESSION_MINUTES = 30;
/** The hold outlives the session slightly, so a session can never complete after its hold lapsed. */
const HOLD_GRACE_MINUTES = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Body {
  items?: CartItem[];
  country?: string;
  holdRef?: string;
  discountCode?: string;
  storeCreditCode?: string;
  email?: string;
  taxId?: string;
  shippingAddress?: { name?: string; line1?: string; line2?: string; city?: string; state?: string; postal?: string; country?: string };
}

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status });
}

export async function POST(req: NextRequest) {
  if (process.env.NEXT_PUBLIC_CHECKOUT_MODE !== "live") {
    if (!adminPasswordMatches(req.headers.get("x-admin-password"))) {
      return json({ error: "Checkout is currently unavailable." }, 403);
    }
  }

  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  const country = (body.country ?? "").toUpperCase();
  if (!isSupportedCountry(country)) return json({ error: "We don't ship to that country yet. Please contact us." }, 400);
  if (!isValidHoldRef(body.holdRef)) return json({ error: "Please refresh the page and try again." }, 400);
  const holdRef = body.holdRef;

  const email = body.email?.trim() ? normalizeEmail(body.email) : null;
  if (email && !EMAIL_RE.test(email)) return json({ error: "Please enter a valid email address." }, 400);

  // ── Items & prices (server-authoritative) ──────────────────────────────────
  const priced = await priceCart(body.items);
  if (!priced.ok) return json({ error: priced.error }, priced.status);
  const { lines, validatedItems, itemsSubtotalCents, campaign, verifiedReservationId } = priced;
  const hasSourcingItems = validatedItems.some((i) => i.fulfillmentType === "sourced_for_you");

  const stackErr = await checkCodeStacking(body.discountCode, validatedItems, campaign);
  if (stackErr) return json({ error: stackErr }, 400);

  // ── Promotional discount (one source, existing rules) ──────────────────────
  let discountAmountCents = 0;
  let discountMetadata: Record<string, string> = {};
  let discountSource: string | null = null;
  let discountCampaignId: string | undefined;
  if (email || body.discountCode?.trim()) {
    const d = await validateDiscount({ customerEmail: email, discountCode: body.discountCode ?? null, subtotalCents: itemsSubtotalCents, verifiedCustomerId: await signedInCustomerIdForCheckout() });
    if (d.valid) {
      discountAmountCents = d.discountAmountCents;
      discountSource = d.source;
      discountCampaignId = d.campaignId;
      discountMetadata = encodeDiscountMeta({
        source: d.source,
        amountCents: d.discountAmountCents,
        subtotalBeforeCents: itemsSubtotalCents,
        ...(d.referralCode ? { code: d.referralCode } : {}),
        ...(d.subscriberCouponCode ? { code: d.subscriberCouponCode } : {}),
        ...(body.discountCode && (d.source === "campaign" || d.source === "campaign_event") ? { code: body.discountCode.trim().toUpperCase() } : {}),
        ...(d.referrerCustomerId ? { referrerCustomerId: d.referrerCustomerId } : {}),
        ...(d.campaignId ? { campaignId: d.campaignId } : {}),
        ...(d.campaignEventId ? { campaignEventId: d.campaignEventId } : {}),
      });
    } else if (body.discountCode?.trim()) {
      // An explicitly entered code that doesn't validate is an error the customer should see.
      return json({ error: d.error }, 400);
    }
  }
  const discountedItemsCents = Math.max(0, itemsSubtotalCents - discountAmountCents);

  // ── Customs tax ID (only for countries whose carriers require one) ─────────
  if (requiresTaxId(country) && !body.taxId?.trim()) return json({ error: "A tax ID is required to ship to that country.", needsTaxId: true }, 400);
  const taxIdCiphertext = body.taxId?.trim() ? encryptTaxId(body.taxId.trim()) : null;
  const taxIdLast4Value = body.taxId?.trim() ? taxIdLast4(body.taxId.trim()) : null;

  // ── Payment-type credits (not discounts) ───────────────────────────────────
  const reservationDepositCents = verifiedReservationId ? await getDepositTotalCents(verifiedReservationId) : 0;
  const usesStoreCredit = !!body.storeCreditCode?.trim();
  if (usesStoreCredit && !email) return json({ error: "Enter your email to use a store credit code.", needsEmail: true }, 400);

  const creditMode = usesStoreCredit || reservationDepositCents > 0;
  const addr = body.shippingAddress;
  if (creditMode) {
    if (!addr?.name?.trim() || !addr.line1?.trim() || !addr.city?.trim() || !addr.postal?.trim()) {
      return json({ error: "Enter your shipping address to apply this credit.", needsAddress: true }, 400);
    }
    if ((addr.country ?? "").toUpperCase() !== country) return json({ error: "The shipping address must be in the selected country." }, 400);
  }

  // ── Shipping ───────────────────────────────────────────────────────────────
  const shippingOptions = buildShippingOptions({ country, itemCount: lines.length, hasSourcingItems: hasSourcingItems && !creditMode });
  const shippingCents = standardShippingCents(country, lines.length);

  // ── Tax for credit-mode orders (address known; automatic tax not used) ─────
  let taxAmountCents = 0;
  let taxCalculationId: string | null = null;
  if (creditMode && country === "US" && (addr?.state ?? "").trim().toUpperCase() === "WA") {
    try {
      // Promotional discounts reduce the taxable selling price; store credit /
      // deposits are payments and do not.
      const lineAmounts = allocateProportionally(lines.map((l) => l.unitAmountCents), discountAmountCents);
      const taxLines = lines.map((l, i) => ({ amount: lineAmounts[i], reference: `L${i + 1}`, tax_code: PRODUCT_TAX_CODE }));
      if (shippingCents > 0) taxLines.push({ amount: shippingCents, reference: "shipping", tax_code: SHIPPING_TAX_CODE });
      const calc = await stripe.tax.calculations.create({
        currency: "usd",
        line_items: taxLines.filter((t) => t.amount > 0),
        customer_details: {
          address: { line1: addr!.line1!.trim(), city: addr!.city!.trim(), state: "WA", postal_code: addr!.postal!.trim(), country: "US" },
          address_source: "shipping",
        },
      });
      taxAmountCents = calc.tax_amount_exclusive;
      taxCalculationId = calc.id;
    } catch (err) {
      console.error("[hosted-checkout] WA tax calculation failed:", err instanceof Error ? err.message : err);
      return json({ error: "We couldn't calculate sales tax for that address. Please check it and try again." }, 400);
    }
  }

  // ── Hold the pieces (atomic; prevents two customers authorizing one piece) ─
  const sessionExpiresAt = new Date(Date.now() + SESSION_MINUTES * 60_000 + 60_000);
  const holdExpiresAt = new Date(sessionExpiresAt.getTime() + HOLD_GRACE_MINUTES * 60_000);
  let holdClaim;
  try {
    holdClaim = await claimCheckoutHolds(holdRef, validatedItems.map((i) => ({ productId: i.productId, optionId: i.optionId ?? null })), holdExpiresAt);
  } catch (err) {
    console.error("[hosted-checkout] hold claim failed:", err instanceof Error ? err.message : err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
  if (!holdClaim.ok) {
    const name = lines.find((l) => l.item.productId === holdClaim.conflictProductId)?.displayLabel ?? "A piece in your cart";
    if (holdClaim.unavailable) return json({ error: `${name} is currently unavailable for purchase.` }, 409);
    return json({ error: `${name} is currently in another customer's checkout. Please try again in about 30 minutes.`, heldProductId: holdClaim.conflictProductId }, 409);
  }
  // One open Checkout Session per piece: expire this browser's earlier sessions.
  for (const prior of holdClaim.priorSessionIds) {
    await stripe.checkout.sessions.expire(prior).catch(() => {});
  }

  const fail = async (status: number, error: string, storeCreditRef?: string | null) => {
    if (storeCreditRef) await releaseStoreCreditReservation(storeCreditRef);
    await releaseHoldsForRef(holdRef);
    return json({ error }, status);
  };

  // ── Store credit (reserved atomically; existing rules) ─────────────────────
  const totalBeforeStoreCreditCents = Math.max(0, discountedItemsCents + shippingCents + taxAmountCents - reservationDepositCents);
  let storeCreditAppliedCents = 0;
  let storeCreditRowId: string | null = null;
  let storeCreditReservationRef: string | null = null;
  if (usesStoreCredit) {
    const validation = await validateStoreCredit({
      code: body.storeCreditCode!,
      email: email!,
      merchandiseSubtotalCents: discountedItemsCents,
      orderTotalCents: totalBeforeStoreCreditCents,
      items: validatedItems.map((i) => ({ productId: i.productId, fulfillmentType: i.fulfillmentType })),
      discountCodeApplied: discountAmountCents > 0,
      otherStoreCreditApplied: false,
    });
    if (!validation.valid) return fail(400, validation.error);
    storeCreditReservationRef = crypto.randomUUID();
    const reservation = await reserveStoreCredit({
      storeCreditId: validation.storeCredit.id,
      amountCents: validation.eligibleAmountCents,
      checkoutReference: storeCreditReservationRef,
    });
    if (!reservation.reserved) return fail(409, "This credit is currently reserved by another checkout. Please try again shortly.");
    storeCreditAppliedCents = validation.eligibleAmountCents;
    storeCreditRowId = validation.storeCredit.id;
  }

  const remainingCents = totalBeforeStoreCreditCents - storeCreditAppliedCents;
  const metaItems = validatedItems.map((i) => ({ productId: i.productId, optionId: i.optionId ?? null, price: i.price, fulfillmentType: i.fulfillmentType }));

  // ── Fully covered by store credit → existing zero-balance workflow ─────────
  if (storeCreditAppliedCents > 0 && remainingCents <= 0) {
    const fees: Record<string, number | string> = {};
    if (shippingCents > 0) fees.shipping = shippingCents / 100;
    if (discountAmountCents > 0) fees.discount = discountAmountCents / 100;
    if (taxAmountCents > 0) fees.tax = taxAmountCents / 100;
    try {
      const result = await finalizeProductOrder({
        stripeSessionId: null,
        stripePaymentIntentId: null,
        stripeCustomerId: null,
        amountTotalCents: totalBeforeStoreCreditCents + reservationDepositCents,
        currency: "usd",
        paymentIsPaid: false,
        customerEmail: email,
        resolvedCustomerName: addr!.name!.trim(),
        customerPhone: null,
        resolvedAddr: {
          name: addr!.name!.trim(), line1: addr!.line1!.trim(), line2: addr!.line2?.trim() || null,
          city: addr!.city!.trim(), state: addr!.state?.trim() || null, postal: addr!.postal!.trim(), country,
          taxIdCiphertext, taxIdLast4: taxIdLast4Value,
        },
        metaItems,
        productNameMap: new Map(validatedItems.map((i) => [i.productId, i.productName])),
        optionLabelMap: new Map(validatedItems.filter((i) => i.optionId).map((i) => [i.optionId as string, i.optionLabel ?? null])),
        feeBreakdown: Object.keys(fees).length ? fees : null,
        discountMeta: discountAmountCents > 0 && discountSource
          ? { source: discountSource, amountCents: discountAmountCents, subtotalBeforeCents: itemsSubtotalCents, campaignId: discountCampaignId }
          : null,
        shippingInsuranceAccepted: false,
        shippingInsuranceDeclinedAcknowledged: false,
        merchandiseSubtotalCents: itemsSubtotalCents,
        isManualCapture: false,
        capturePaymentMethod: null,
        latestStripeStatus: null,
        authorizationExpiresAt: null,
        sourcingRequestId: null,
        sourcingCreditAppliedCents: 0,
        storeCreditId: storeCreditRowId,
        storeCreditUsedCents: storeCreditAppliedCents,
        storeCreditReservationRef,
        stripeAmountCents: 0,
        reservationId: verifiedReservationId,
        reservationDepositCreditCents: reservationDepositCents,
        checkoutFlow: "hosted",
      });
      await releaseHoldsForRef(holdRef);
      if (!result) return fail(500, "This order could not be completed. Please try again.", storeCreditReservationRef);
      await recordPlacedByCustomer(result.orderId, await signedInCustomerIdForCheckout());
      return json({
        zeroBalance: true,
        orderNumber: result.orderNumber,
        redirectUrl: `${SITE_URL}/checkout/success?order_number=${encodeURIComponent(result.orderNumber ?? "")}`,
      });
    } catch (err) {
      console.error("[hosted-checkout] zero-balance finalization failed:", err instanceof Error ? err.message : err);
      return fail(500, "This order could not be completed. Please try again.", storeCreditReservationRef);
    }
  }

  // ── One Stripe coupon for discount + deposit + store credit ────────────────
  let couponId: string | null = null;
  const couponCents = discountAmountCents + reservationDepositCents + storeCreditAppliedCents;
  if (couponCents > 0) {
    const parts = [
      discountAmountCents > 0 ? "Discount" : null,
      storeCreditAppliedCents > 0 ? "Store Credit" : null,
      reservationDepositCents > 0 ? "Deposit" : null,
    ].filter(Boolean);
    try {
      const coupon = await stripe.coupons.create({ amount_off: couponCents, currency: "usd", duration: "once", name: parts.join(" + ") || "Discount", max_redemptions: 1 });
      couponId = coupon.id;
    } catch (err) {
      console.error("[hosted-checkout] coupon creation failed:", err instanceof Error ? err.message : err);
      return fail(500, "Something went wrong. Please try again.", storeCreditReservationRef);
    }
  }

  // ── Line items ─────────────────────────────────────────────────────────────
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = lines.map((l) => ({
    price_data: {
      currency: "usd",
      unit_amount: l.unitAmountCents,
      tax_behavior: "exclusive",
      product_data: { name: l.displayLabel, tax_code: PRODUCT_TAX_CODE, ...(l.thumbnail ? { images: [l.thumbnail] } : {}) },
    },
    quantity: 1,
  }));
  if (taxAmountCents > 0) {
    // Credit-mode WA orders only (automatic tax is off for these sessions).
    lineItems.push({ price_data: { currency: "usd", unit_amount: taxAmountCents, tax_behavior: "exclusive", product_data: { name: "Washington State Sales Tax" } }, quantity: 1 });
  }

  // ── Metadata (read by the webhook) ─────────────────────────────────────────
  const metadata: Record<string, string> = {
    ...encodeCheckoutItems(metaItems),
    ...discountMetadata,
    ...campaignMetadata(campaign),
    ...(email ? { cust_email: email } : {}),
    ...accountMetadata(await signedInCustomerIdForCheckout()),
    ...(taxIdCiphertext ? { ship_tax_id_enc: taxIdCiphertext, ship_tax_id_last4: taxIdLast4Value! } : {}),
    ...(taxCalculationId ? { tax_calculation_id: taxCalculationId } : {}),
    ...(storeCreditAppliedCents > 0 && storeCreditRowId && storeCreditReservationRef
      ? { store_credit_id: storeCreditRowId, store_credit_reservation_ref: storeCreditReservationRef, store_credit_applied_cents: String(storeCreditAppliedCents) }
      : {}),
    ...(verifiedReservationId ? { reservation_id: verifiedReservationId, reservation_deposit_credit_cents: String(reservationDepositCents) } : {}),
    ...(creditMode && addr
      ? {
          ship_name: addr.name!.trim(), ship_line1: addr.line1!.trim(), ship_city: addr.city!.trim(),
          ship_postal: addr.postal!.trim(), ship_country: country,
          ...(addr.line2?.trim() ? { ship_line2: addr.line2.trim() } : {}),
          ...(addr.state?.trim() ? { ship_state: addr.state.trim() } : {}),
        }
      : { ship_country_selected: country }),
    payment_method: "hosted",
    capture_mode: "manual",
    checkout_flow: "hosted",
    hold_ref: holdRef,
  };

  const baseParams: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    currency: "usd",
    line_items: lineItems,
    payment_intent_data: { capture_method: "manual" },
    ...(email ? { customer_email: email } : {}),
    // Address collection & automatic tax only when the address isn't already known.
    ...(creditMode
      ? {}
      : {
          shipping_address_collection: { allowed_countries: [country as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry] },
          automatic_tax: { enabled: process.env.STRIPE_AUTOMATIC_TAX !== "off" },
        }),
    shipping_options: shippingOptions,
    billing_address_collection: "auto",
    expires_at: Math.floor(sessionExpiresAt.getTime() / 1000),
    success_url: `${SITE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/checkout?cancelled={CHECKOUT_SESSION_ID}`,
    consent_collection: { terms_of_service: "required" },
    custom_text: {
      terms_of_service_acceptance: {
        message: "I agree to the [Store Policy](https://www.bingbingjade.com/policy) and [FAQ](https://www.bingbingjade.com/faq).",
      },
      submit: { message: "Your payment is authorized now and only charged once we confirm your order." },
    },
    ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
    metadata,
  };

  let session: Stripe.Checkout.Session;
  try {
    session = await createSessionWithFallback(baseParams, hostedPaymentMethodTypes(country));
  } catch (err) {
    console.error("[hosted-checkout] session creation failed:", err instanceof Error ? err.message : err);
    if (couponId) await stripe.coupons.del(couponId).catch(() => {});
    return fail(500, "We couldn't start checkout. Please try again.", storeCreditReservationRef);
  }

  await attachSessionToHolds(holdRef, session.id);
  return json({ url: session.url });
}

/**
 * Create the session with the full payment-method list; if Stripe rejects a
 * method that isn't enabled on the account (e.g. Link or a BNPL provider),
 * retry with card only. Manual capture is kept in every attempt — this never
 * falls back to automatic capture.
 */
async function createSessionWithFallback(params: Stripe.Checkout.SessionCreateParams, methods: string[]): Promise<Stripe.Checkout.Session> {
  try {
    return await stripe.checkout.sessions.create({ ...params, payment_method_types: methods as Stripe.Checkout.SessionCreateParams.PaymentMethodType[] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (methods.length > 1 && /payment_method_types|payment method type|not (activated|enabled|supported)/i.test(msg)) {
      console.warn("[hosted-checkout] Payment method list rejected, retrying with card only:", msg);
      return stripe.checkout.sessions.create({ ...params, payment_method_types: ["card"] });
    }
    throw err;
  }
}
