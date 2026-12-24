import { adminPasswordMatches } from "@/lib/staff-session";
import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { unavailableReason } from "@/lib/listings/visibility";
import { encodeCheckoutItems, encodeDiscountMeta, decodeDiscountMeta } from "@/lib/stripe-metadata";
import { validateDiscount, normalizeEmail } from "@/lib/discount";
import { computeAvailableCredit } from "@/lib/sourcing-classification";
import type { LedgerRow } from "@/lib/sourcing-classification";
import type { CartItem } from "@/types/cart";
import { getShippingZone, calculateShipping, calculateStripeFee, calculateBnplFee, ALLOWED_COUNTRIES, ACTIVE_BNPL_METHODS } from "@/lib/shipping";
import { requiresTaxId, encryptTaxId, taxIdLast4 } from "@/lib/tax-id";
import { checkCustomerRestriction, logBlockedAttempt } from "@/lib/customer-restrictions";
import { validateStoreCredit, reserveStoreCredit, releaseStoreCreditReservation } from "@/lib/store-credit";
import { finalizeProductOrder } from "@/lib/orders";
import { accountMetadata, recordPlacedByCustomer, signedInCustomerIdForCheckout } from "@/lib/customer-platform/order-association";
import { getDepositTotalCents } from "@/lib/reservations";
import crypto from "crypto";
import { isSharedDataTestDeployment, TEST_DEPLOYMENT_REFUSAL } from "@/lib/test-environment";

const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com").replace(/\/$/, "");

export async function POST(req: NextRequest) {
  // Preview shares the production database: checkout would create real
  // orders, mark genuine pieces sold and consume real credits. Refused here
  // as well as in middleware; test checkout locally instead.
  if (isSharedDataTestDeployment()) {
    return NextResponse.json({ error: TEST_DEPLOYMENT_REFUSAL }, { status: 403 });
  }

  // In beta mode, checkout is admin-only
  if (process.env.NEXT_PUBLIC_CHECKOUT_MODE !== "live") {
    const adminPassword = req.headers.get("x-admin-password");
    if (!adminPasswordMatches(adminPassword)) {
      return NextResponse.json({ error: "Checkout is currently unavailable." }, { status: 403 });
    }
  }

  let body: {
    items: CartItem[];
    expedited?: boolean;
    shippingInsurance?: boolean;
    shippingInsuranceDeclinedAcknowledged?: boolean;
    customerEmail?: string;
    discountCode?: string;
    storeCreditCode?: string;
    sourcingRequestId?: string;
    // taxAmountCents/taxCalculationId intentionally not accepted here — WA tax
    // is always computed server-side (see below), never trusted from the client.
    shippingAddress?: {
      name: string;
      line1: string;
      line2?: string;
      city: string;
      state?: string;
      postal: string;
      country: string;
    };
    taxId?: string;
    paymentMethod?: "standard" | "bnpl";
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { items } = body;
  if (!Array.isArray(items) || items.length === 0) {
    return NextResponse.json({ error: "Cart is empty." }, { status: 400 });
  }

  const MAX_CART_SIZE = 10;
  if (items.length > MAX_CART_SIZE) {
    return NextResponse.json(
      { error: `Cart cannot exceed ${MAX_CART_SIZE} items. Please contact us for large orders.` },
      { status: 400 }
    );
  }

  const supabase = supabaseAdmin;

  // ── Validate each item server-side ───────────────────────────────────────────
  const lineItems: {
    price_data: {
      currency: string;
      product_data: { name: string; images?: string[] };
      unit_amount: number;
      tax_behavior: "exclusive";
    };
    quantity: number;
  }[] = [];
  const validatedItems: CartItem[] = [];

  // Campaign event tracking (populated during the per-item loop)
  const itemCampaignEvents: Array<{
    productId: string;
    campaignEventId: string | null;
    campaignEventName: string | null;
    originalPrice: number | null;
    finalPrice: number;
  }> = [];
  const appliedCampaignEventIds = new Set<string>();
  let anyCampaignEventApplied = false;
  let allAppliedAllowStack = true; // flipped false if any applied campaign has allow_coupon_stack=false

  // A cart holds at most one reserved+unlocked item in practice (reservation
  // codes are entered per-product on the product page) — this is the reservation
  // whose deposit credit gets applied at checkout.
  let verifiedReservationId: string | null = null;

  for (const item of items) {
    if (!item.productId) {
      return NextResponse.json({ error: "Invalid cart item." }, { status: 400 });
    }

    const { data: product, error: pErr } = await supabase
      .from("products")
      .select("id, name, status, price_display_usd, sale_price_usd, public_id, slug, quick_ship, reserved_until, is_published")
      .eq("id", item.productId)
      .single();

    if (pErr || !product) {
      return NextResponse.json({ error: `Product not found: ${item.productName}` }, { status: 400 });
    }

    const unavailable = unavailableReason(product);
    if (unavailable) return NextResponse.json({ error: unavailable }, { status: 409 });

    // Reserved product: verify unlock token
    if (
      product.status === "reserved" &&
      product.reserved_until &&
      new Date(product.reserved_until as string) > new Date()
    ) {
      const reservationId = item.reservationId ?? null;
      if (!reservationId) {
        return NextResponse.json(
          { error: `"${product.name}" is currently reserved. Please enter your reservation code to continue.` },
          { status: 409 }
        );
      }
      const { data: res } = await supabase
        .from("product_reservations")
        .select("id, expires_at")
        .eq("id", reservationId)
        .eq("product_id", item.productId)
        .is("cancelled_at", null)
        .maybeSingle();

      if (!res || new Date(res.expires_at as string) <= new Date()) {
        return NextResponse.json(
          { error: `"${product.name}" is currently reserved. Please enter your reservation code to continue.` },
          { status: 409 }
        );
      }
      verifiedReservationId = res.id;
    }

    let serverPrice: number | null = null;
    // Raw option price preserved separately for campaign percent/fixed calculations.
    // When an option exists, campaign discounts should be based on the option's own price
    // rather than the product-level price_display_usd.
    let optionBasePrice: number | null = null;
    let displayLabel = product.name;

    if (item.optionId) {
      const { data: option, error: oErr } = await supabase
        .from("product_options")
        .select("id, label, price_usd, status")
        .eq("id", item.optionId)
        .eq("product_id", item.productId)
        .single();

      if (oErr || !option) {
        return NextResponse.json({
          error: `Your cart item "${product.name}" is outdated — please remove it and re-add it from the product page.`,
        }, { status: 400 });
      }

      if (option.status === "sold") {
        return NextResponse.json({
          error: `The selected option for "${product.name}" is sold out.`,
        }, { status: 409 });
      }

      if (option.label) displayLabel = `${product.name} — ${option.label}`;
      optionBasePrice = option.price_usd ?? null;
      serverPrice = option.price_usd ?? product.price_display_usd;
    } else {
      serverPrice = product.sale_price_usd ?? product.price_display_usd;
      // Only apply the on_sale override for non-option items; option prices are
      // self-contained and must not be clobbered by the parent product's sale price.
      if (product.status === "on_sale" && product.sale_price_usd != null) {
        serverPrice = product.sale_price_usd;
      }
    }

    // ── Campaign event price resolution ──────────────────────────────────────
    // Runs after all normal pricing is settled. For percent/fixed campaign discounts,
    // base the calculation on the option price (if any) or the product list price —
    // not on sale_price_usd — so the discount is off the real price, not a sale price.
    const campaignCalcBase = optionBasePrice ?? product.price_display_usd;
    const originalServerPrice = serverPrice;
    let appliedCampaignEventId: string | null = null;
    let appliedCampaignEventName: string | null = null;
    let appliedAllowStack = true;

    {
      const nowIso = new Date().toISOString();
      const { data: campaignRows } = await supabase
        .from("campaign_event_products")
        .select(`
          event_price_usd,
          campaign_events (
            id, name, status, discount_type, discount_value,
            allow_coupon_stack, starts_at, ends_at
          )
        `)
        .eq("product_id", item.productId);

      let bestEventPrice: number | null = null;

      for (const row of (campaignRows ?? [])) {
        const ce = row.campaign_events as unknown as {
          id: string; name: string; status: string;
          discount_type: string | null; discount_value: number | null;
          allow_coupon_stack: boolean; starts_at: string | null; ends_at: string | null;
        } | null;
        if (!ce || ce.status !== "active") continue;
        if (ce.starts_at && ce.starts_at > nowIso) continue;
        if (ce.ends_at && ce.ends_at < nowIso) continue;

        let eventPrice: number | null = null;
        if (row.event_price_usd != null) {
          // Explicit per-product event price — no further calculation needed
          eventPrice = Number(row.event_price_usd);
        } else if (ce.discount_type === "percent" && ce.discount_value != null && campaignCalcBase != null) {
          eventPrice = campaignCalcBase * (1 - (ce.discount_value as number) / 100);
        } else if (ce.discount_type === "fixed" && ce.discount_value != null && campaignCalcBase != null) {
          eventPrice = campaignCalcBase - (ce.discount_value as number);
        }

        if (eventPrice == null || eventPrice <= 0) continue;

        // Among all active campaigns that include this product, use the lowest price
        if (bestEventPrice === null || eventPrice < bestEventPrice) {
          bestEventPrice = eventPrice;
          appliedCampaignEventId = ce.id;
          appliedCampaignEventName = ce.name;
          appliedAllowStack = ce.allow_coupon_stack;
        }
      }

      // Apply only when the campaign price strictly beats the current server price
      if (
        bestEventPrice !== null &&
        originalServerPrice !== null &&
        bestEventPrice < originalServerPrice
      ) {
        serverPrice = bestEventPrice;
      } else {
        // No improvement — discard campaign attribution
        appliedCampaignEventId = null;
        appliedCampaignEventName = null;
        appliedAllowStack = true;
      }
    }

    if (appliedCampaignEventId) {
      appliedCampaignEventIds.add(appliedCampaignEventId);
      anyCampaignEventApplied = true;
      if (!appliedAllowStack) allAppliedAllowStack = false;
    }

    itemCampaignEvents.push({
      productId: item.productId,
      campaignEventId: appliedCampaignEventId,
      campaignEventName: appliedCampaignEventName,
      originalPrice: originalServerPrice,
      finalPrice: serverPrice ?? 0,
    });
    // ─────────────────────────────────────────────────────────────────────────

    if (serverPrice == null || serverPrice <= 0) {
      return NextResponse.json(
        { error: `"${product.name}" has no price set. Please contact us directly.` },
        { status: 400 }
      );
    }

    const unitAmount = Math.round(serverPrice * 100);
    const images: string[] = [];
    if (item.thumbnail) images.push(item.thumbnail);

    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: displayLabel, ...(images.length > 0 ? { images } : {}) },
        unit_amount: unitAmount,
        tax_behavior: "exclusive",
      },
      quantity: 1,
    });

    const fulfillmentType = item.fulfillmentType ?? (product.quick_ship ? "available_now" : "sourced_for_you");
    validatedItems.push({ ...item, price: serverPrice, fulfillmentType });
  }

  // ── Ship Now / Sourced for You cannot be mixed in one checkout ───────────────
  // Every checkout is authorize-now, capture-later (Stripe manual capture):
  //  - Sourced for You: captured once the overseas vendor confirms availability.
  //  - Ship Now: confirmed immediately; captured by an admin after the 24-hour
  //    change-of-mind window, so a mistaken order can be released with no
  //    Stripe fee.
  // The two flows confirm, email and fulfil differently, so they still check
  // out separately.
  const presentFulfillmentTypes = new Set(validatedItems.map((i) => i.fulfillmentType));
  if (presentFulfillmentTypes.size > 1) {
    return NextResponse.json(
      { error: "Ship Now and Sourced for You items require separate checkout because sourced items must first be confirmed with our overseas partner." },
      { status: 400 }
    );
  }

  // Note: Klarna, Afterpay/Clearpay, and Affirm all support Stripe manual capture
  // in this integration (verified end-to-end in test mode — authorize, capture,
  // AND cancel-without-refund all confirmed for every method below), so BNPL is
  // allowed for Sourced for You the same as Ship Now. Stripe itself rejects
  // capture_method: "manual" outright for any payment method that doesn't
  // support it (fails loud at session creation, never silently falls back to
  // auto-capture) — see the try/catch around session creation below.

  // ── Campaign event: coupon eligibility + stacking checks ─────────────────────
  if (body.discountCode) {
    const upperCode = body.discountCode.trim().toUpperCase();

    // Determine whether this code belongs to a campaign_event
    const { data: ceForCode } = await supabase
      .from("campaign_events")
      .select("id, allow_coupon_stack")
      .eq("coupon_code", upperCode)
      .maybeSingle();

    if (ceForCode) {
      // Campaign event code — verify at least one cart product is in that campaign
      const cartProductIds = validatedItems.map((i) => i.productId);
      const { data: eligibleRows } = await supabase
        .from("campaign_event_products")
        .select("product_id")
        .eq("campaign_id", ceForCode.id)
        .in("product_id", cartProductIds);

      if (!eligibleRows || eligibleRows.length === 0) {
        return NextResponse.json(
          { error: "This code only applies to selected event items." },
          { status: 400 }
        );
      }

      // Default: no stacking. If event pricing is already baked into item prices
      // for this campaign (or any other), reject the additional coupon discount
      // unless this campaign explicitly allows it.
      if (anyCampaignEventApplied && !ceForCode.allow_coupon_stack) {
        return NextResponse.json(
          { error: "Event pricing cannot be combined with this discount code." },
          { status: 400 }
        );
      }
    } else if (anyCampaignEventApplied && !allAppliedAllowStack) {
      // A non-campaign-event discount code was entered while a non-stackable campaign
      // markdown is already priced into the items — reject the code
      return NextResponse.json(
        { error: "Event pricing cannot be combined with this discount code." },
        { status: 400 }
      );
    }
  }

  // ── Server-side discount validation ──────────────────────────────────────────
  const itemsSubtotalCents = Math.round(
    validatedItems.reduce((sum, i) => sum + (i.price ?? 0), 0) * 100
  );

  let discountAmountCents = 0;
  let discountMetadata: Record<string, string> = {};

  if (body.customerEmail || body.discountCode) {
    const email = body.customerEmail ? normalizeEmail(body.customerEmail) : null;
    const discountResult = await validateDiscount({
      customerEmail: email,
      discountCode: body.discountCode ?? null,
      subtotalCents: itemsSubtotalCents,
      verifiedCustomerId: await signedInCustomerIdForCheckout(),
    });

    if (discountResult.valid) {
      discountAmountCents = discountResult.discountAmountCents;
      discountMetadata = encodeDiscountMeta({
        source: discountResult.source,
        amountCents: discountResult.discountAmountCents,
        subtotalBeforeCents: itemsSubtotalCents,
        ...(discountResult.referralCode ? { code: discountResult.referralCode } : {}),
        ...(discountResult.subscriberCouponCode ? { code: discountResult.subscriberCouponCode } : {}),
        ...(body.discountCode && (discountResult.source === "campaign" || discountResult.source === "campaign_event")
          ? { code: body.discountCode.trim().toUpperCase() }
          : {}),
        ...(discountResult.referrerCustomerId
          ? { referrerCustomerId: discountResult.referrerCustomerId }
          : {}),
        ...(discountResult.campaignId ? { campaignId: discountResult.campaignId } : {}),
        ...(discountResult.campaignEventId ? { campaignEventId: discountResult.campaignEventId } : {}),
      });
    }
    // Discount validation failure is non-fatal — checkout proceeds without it
  }

  // ── Validate shipping address ─────────────────────────────────────────────────
  const addr = body.shippingAddress;
  const allowedCountryCodes = new Set(ALLOWED_COUNTRIES.map((c) => c.code));
  if (!addr || !addr.name || !addr.line1 || !addr.postal || !addr.country) {
    return NextResponse.json({ error: "Shipping address is required." }, { status: 400 });
  }
  if (!allowedCountryCodes.has(addr.country)) {
    return NextResponse.json({ error: "Shipping to that country is not supported." }, { status: 400 });
  }
  if (requiresTaxId(addr.country) && !body.taxId?.trim()) {
    return NextResponse.json({ error: "A tax ID is required to ship to that country." }, { status: 400 });
  }
  // Encrypted immediately — plaintext never touches Stripe metadata, logs, or
  // any layer below this. See lib/tax-id.ts.
  const taxIdCiphertext = body.taxId?.trim() ? encryptTaxId(body.taxId.trim()) : null;
  const taxIdLast4Value = body.taxId?.trim() ? taxIdLast4(body.taxId.trim()) : null;

  // ── Customer restriction check ────────────────────────────────────────────────
  {
    const restrictionResult = await checkCustomerRestriction({
      email: body.customerEmail ?? null,
      name: addr.name,
      phone: null,
      shippingAddress: {
        line1: addr.line1,
        city: addr.city,
        state: addr.state ?? null,
        postal: addr.postal,
        country: addr.country,
      },
      customerId: null,
    });

    if (restrictionResult.blocked || restrictionResult.flagged) {
      logBlockedAttempt({
        restrictionId: restrictionResult.restrictionId!,
        matchedSignals: restrictionResult.matchedSignals ?? [],
        attemptedCustomer: {
          email: body.customerEmail ?? null,
          name: addr.name,
          line1: addr.line1,
          city: addr.city,
          state: addr.state ?? null,
          postal: addr.postal,
          country: addr.country,
        },
        cartSnapshot: {
          itemCount: validatedItems.length,
          subtotalCents: itemsSubtotalCents,
          items: validatedItems.map((i) => ({ productId: i.productId, name: i.productName, price: i.price })),
        },
      }).catch(() => {});
    }

    if (restrictionResult.blocked) {
      return NextResponse.json(
        { error: "We're unable to complete this order online at this time. Please contact us if you believe this was a mistake." },
        { status: 403 }
      );
    }
  }

  const paymentMethod = body.paymentMethod ?? "standard";
  // BNPL only allowed for US shipping
  if (paymentMethod === "bnpl" && addr.country !== "US") {
    return NextResponse.json({ error: "Installment payments are only available for US shipping addresses." }, { status: 400 });
  }

  // ── Build shipping + fee line items ──────────────────────────────────────────
  const hasSourcingItems = validatedItems.some((i) => (i.fulfillmentType ?? "sourced_for_you") === "sourced_for_you");
  const isPrioritySourcing = body.expedited && hasSourcingItems;
  const zone = getShippingZone(addr.country);
  const shippingFee = isPrioritySourcing
    ? 100 + (validatedItems.length - 1) * 10
    : calculateShipping(zone, validatedItems.length);
  const shippingType = isPrioritySourcing ? "Priority Sourcing" : "Shipping";
  const shippingLabel =
    validatedItems.length > 1
      ? `${shippingType} (${validatedItems.length} pieces)`
      : shippingType;

  lineItems.push({
    price_data: {
      currency: "usd",
      product_data: { name: shippingLabel },
      unit_amount: shippingFee * 100,
      tax_behavior: "exclusive",
    },
    quantity: 1,
  });

  // Shipping insurance: 5% of item subtotal (before discount — covers declared value)
  const insuranceFeeCents = body.shippingInsurance
    ? Math.round(itemsSubtotalCents * 0.05)
    : 0;
  if (insuranceFeeCents > 0) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: "Shipping Insurance (5%)" },
        unit_amount: insuranceFeeCents,
        tax_behavior: "exclusive",
      },
      quantity: 1,
    });
  }

  // Transaction fee: gross-up so seller nets full amount after Stripe deducts their fee.
  // Domestic (US): 2.9% + $0.30 | International: 4.4% + $0.30
  const discountedItemsCents = Math.max(0, itemsSubtotalCents - discountAmountCents);

  // Reservation deposit credit — applied as a coupon but does NOT reduce the fee base.
  // Fee is calculated on the full (pre-deposit) discounted subtotal so the seller is made whole.
  // Re-derived server-side from the actual recorded deposit payments — never trust
  // body.reservationDepositAmountCents, which a client could set to any value.
  const reservationDepositCents = verifiedReservationId
    ? await getDepositTotalCents(verifiedReservationId)
    : 0;

  // Threaded into Stripe session metadata so the webhook can, at order-creation
  // time, backfill the order's payment history with these historical deposits
  // and correct orders.amount_total back to the full (pre-deposit) sale price.
  const reservationMetadata: Record<string, string> = verifiedReservationId
    ? { reservation_id: verifiedReservationId, reservation_deposit_credit_cents: String(reservationDepositCents) }
    : {};

  // Tax (WA only) — computed authoritatively here, server-side, via Stripe Tax.
  // Never trust body.taxAmountCents: the client-side figure is a preview only
  // (same trust boundary as price/discount elsewhere in this route). Stripe Tax
  // already resolves the correct combined state+local rate per exact address —
  // what matters is feeding it the full taxable base: WA treats delivery
  // charges and seller-added fees like shipping insurance as part of the
  // taxable "selling price" (RCW 82.08.010 / WAC 458-20-110), so both must be
  // included alongside merchandise, not just the item prices.
  let taxAmountCents = 0;
  let taxCalculationId: string | null = null;
  if (addr.country === "US" && addr.state?.toUpperCase() === "WA") {
    try {
      const taxLineItems = validatedItems.map((item, i) => ({
        amount: Math.round((item.price ?? 0) * 100),
        reference: `L${i + 1}`,
        tax_code: "txcd_99999999",
      }));
      if (shippingFee > 0) {
        taxLineItems.push({ amount: shippingFee * 100, reference: "shipping", tax_code: "txcd_99999999" });
      }
      if (insuranceFeeCents > 0) {
        taxLineItems.push({ amount: insuranceFeeCents, reference: "insurance", tax_code: "txcd_99999999" });
      }
      const calculation = await stripe.tax.calculations.create({
        currency: "usd",
        line_items: taxLineItems,
        customer_details: {
          address: { line1: addr.line1, city: addr.city, state: "WA", postal_code: addr.postal, country: "US" },
          address_source: "shipping",
        },
      });
      taxAmountCents = calculation.tax_amount_exclusive;
      taxCalculationId = calculation.id;
    } catch (err) {
      // Non-fatal: an address Stripe Tax can't resolve shouldn't block checkout.
      // Falls back to $0 tax rather than guessing a rate.
      console.error("[stripe/checkout] WA tax calculation failed (non-fatal, tax omitted):", err);
    }
  }
  if (taxAmountCents > 0) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: "Washington State Sales Tax" },
        unit_amount: taxAmountCents,
        tax_behavior: "exclusive",
      },
      quantity: 1,
    });
  }

  // Fee base excludes the deposit — deposit reduces payment but not the fee.
  const subtotalForFeeCents = discountedItemsCents + insuranceFeeCents + shippingFee * 100 + taxAmountCents;
  const feeFor = (baseCents: number) => paymentMethod === "bnpl"
    ? calculateBnplFee(baseCents)
    : calculateStripeFee(baseCents, zone);
  // Fee before any store credit. Sourcing credit's cap is computed from it, as
  // before; the fee actually charged is settled once store credit is known.
  const baseTransactionFeeCents = feeFor(subtotalForFeeCents);

  // ── Apply sourcing credit (Option B) ─────────────────────────────────────────
  // Credit is applied as a direct reduction — Stripe receives the adjusted amount.
  let sourcingCreditApplied = 0;
  let sourcingRequestId: string | null = body.sourcingRequestId?.trim() || null;

  if (sourcingRequestId) {
    const { data: sourcingReq } = await supabaseAdmin
      .from("sourcing_requests")
      .select("id, customer_email, deposit_amount_cents, payment_status, credit_expires_at, credit_claimed_at, credit_claimed_session_id")
      .eq("id", sourcingRequestId)
      .maybeSingle();

    if (!sourcingReq || sourcingReq.payment_status !== "paid") {
      return NextResponse.json({ error: "Sourcing credit not found or not yet paid." }, { status: 400 });
    }

    const now = new Date();
    if (sourcingReq.credit_expires_at && new Date(sourcingReq.credit_expires_at as string) < now) {
      return NextResponse.json({ error: "This sourcing credit has expired." }, { status: 400 });
    }

    // Check if credit is currently locked by another active checkout (not expired)
    const LOCK_EXPIRY_MINUTES = 30;
    const lockExpiresAt = sourcingReq.credit_claimed_at
      ? new Date(new Date(sourcingReq.credit_claimed_at as string).getTime() + LOCK_EXPIRY_MINUTES * 60 * 1000)
      : null;
    if (lockExpiresAt && lockExpiresAt > now) {
      return NextResponse.json({ error: "This sourcing credit is currently reserved in another checkout. Please try again in 30 minutes." }, { status: 409 });
    }

    // Fetch ledger to compute available balance
    const { data: ledger } = await supabaseAdmin
      .from("sourcing_credit_ledger")
      .select("event_type, amount_cents")
      .eq("sourcing_request_id", sourcingRequestId);

    const available = computeAvailableCredit(
      sourcingReq.deposit_amount_cents as number,
      (ledger ?? []) as LedgerRow[]
    );

    if (available <= 0) {
      return NextResponse.json({ error: "No remaining credit on this sourcing request." }, { status: 400 });
    }

    // Grand total before credit (items after coupon discount + shipping + tx fee)
    const totalBeforeCredit = discountedItemsCents + baseTransactionFeeCents + shippingFee * 100;
    sourcingCreditApplied = Math.min(available, totalBeforeCredit);

    if (sourcingCreditApplied <= 0) {
      return NextResponse.json({ error: "Credit could not be applied to this order." }, { status: 400 });
    }

    // Atomic lock: only claims if not already claimed (or lock has expired)
    const lockExpiry = new Date(now.getTime() - LOCK_EXPIRY_MINUTES * 60 * 1000).toISOString();
    const { data: claimResult } = await supabaseAdmin
      .from("sourcing_requests")
      .update({
        credit_claimed_at: now.toISOString(),
        credit_claimed_session_id: "pending",
        updated_at: now.toISOString(),
      })
      .eq("id", sourcingRequestId)
      .eq("payment_status", "paid")
      .or(`credit_claimed_at.is.null,credit_claimed_at.lt.${lockExpiry}`)
      .select("id");

    if (!claimResult || claimResult.length === 0) {
      return NextResponse.json({ error: "Credit was just claimed by another checkout. Please try again shortly." }, { status: 409 });
    }
  }

  // ── Apply store credit (payment method, not a promotional discount) ──────────
  // Reduces only the amount sent to Stripe (steps 1-6 above are already fully
  // computed and unaffected). Never folded into discountAmountCents/discount_
  // source — tracked separately end to end, per the store-credit spec.
  let storeCreditAppliedCents = 0;
  let storeCreditRowId: string | null = null;
  let storeCreditReservationRef: string | null = null;

  // Everything owed except the processing fee. Store credit is capped to this:
  // it never pays a processing fee, because the part it covers never goes
  // through Stripe and so incurs no fee.
  // (A sourcing credit can exceed this, eating into the fee: hence raw + clamp.)
  const rawTotalExFeeCents = discountedItemsCents + insuranceFeeCents + shippingFee * 100 + taxAmountCents
    - sourcingCreditApplied - reservationDepositCents;
  const totalBeforeStoreCreditExFeeCents = Math.max(0, rawTotalExFeeCents);

  if (body.storeCreditCode) {
    if (!body.customerEmail) {
      return NextResponse.json({ error: "Enter your email before applying a store credit code." }, { status: 400 });
    }

    const validation = await validateStoreCredit({
      code: body.storeCreditCode,
      email: body.customerEmail,
      merchandiseSubtotalCents: discountedItemsCents,
      orderTotalCents: totalBeforeStoreCreditExFeeCents,
      items: validatedItems.map((i) => ({
        productId: i.productId,
        fulfillmentType: i.fulfillmentType ?? "sourced_for_you",
      })),
      discountCodeApplied: discountAmountCents > 0,
      otherStoreCreditApplied: false,
    });

    if (!validation.valid) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    storeCreditReservationRef = crypto.randomUUID();
    const reservation = await reserveStoreCredit({
      storeCreditId: validation.storeCredit.id,
      amountCents: validation.eligibleAmountCents,
      checkoutReference: storeCreditReservationRef,
    });

    if (!reservation.reserved) {
      return NextResponse.json(
        { error: "This credit is currently reserved by another checkout. Please try again shortly." },
        { status: 409 }
      );
    }

    storeCreditAppliedCents = validation.eligibleAmountCents;
    storeCreditRowId = validation.storeCredit.id;
  }

  // ── Processing fee, on what Stripe actually charges ──────────────────────────
  // Store credit is a payment method that never reaches Stripe, so the fee is
  // grossed up on the fee base less the credit (none when credit covers it all).
  // Without store credit this is exactly the pre-credit fee.
  const transactionFeeAmount = storeCreditAppliedCents <= 0
    ? baseTransactionFeeCents
    : storeCreditAppliedCents >= totalBeforeStoreCreditExFeeCents
      ? 0
      : feeFor(subtotalForFeeCents - storeCreditAppliedCents);
  if (transactionFeeAmount > 0) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: paymentMethod === "bnpl" ? "Installment Fee" : "Transaction Fee" },
        unit_amount: transactionFeeAmount,
        tax_behavior: "exclusive",
      },
      quantity: 1,
    });
  }

  // ── Zero-balance order: store credit covers the full remaining amount ────────
  // No Stripe Checkout Session is created — order creation runs synchronously
  // through the same shared logic the webhook uses (finalizeProductOrder),
  // including inventory reservation, shipments, and the confirmation email.
  const grandTotalBeforeStoreCreditCents = Math.max(0, rawTotalExFeeCents + transactionFeeAmount);
  const remainingAfterStoreCreditCents = grandTotalBeforeStoreCreditCents - storeCreditAppliedCents;

  if (storeCreditAppliedCents > 0 && remainingAfterStoreCreditCents <= 0) {
    const isBnplFee = paymentMethod === "bnpl";
    const fees: Record<string, number | string> = {};
    if (shippingFee > 0) fees.shipping = shippingFee;
    if (insuranceFeeCents > 0) fees.insurance = insuranceFeeCents / 100;
    if (transactionFeeAmount > 0) fees[isBnplFee ? "bnpl" : "paypal"] = transactionFeeAmount / 100;
    if (discountAmountCents > 0) fees.discount = discountAmountCents / 100;
    if (taxAmountCents > 0) fees.tax = taxAmountCents / 100;

    const productNameMap = new Map(validatedItems.map((i) => [i.productId, i.productName]));
    const optionLabelMap = new Map(
      validatedItems.filter((i) => i.optionId).map((i) => [i.optionId as string, i.optionLabel ?? null])
    );

    // COGS is snapshotted inside finalizeProductOrder (lib/pricing/cost-snapshot.ts).

    // orders.amount_total must be the TRUE full sale price — grandTotalBeforeStoreCreditCents
    // already correctly excludes store credit, but it also nets out the reservation
    // deposit (needed to determine how much store credit/Stripe must cover here).
    // A deposit isn't a discount — it's cash already collected for this same sale —
    // so add it back for the order's recorded total.
    const trueOrderTotalCents = grandTotalBeforeStoreCreditCents + reservationDepositCents;

    let finalizeResult: Awaited<ReturnType<typeof finalizeProductOrder>>;
    try {
      finalizeResult = await finalizeProductOrder({
        stripeSessionId: null,
        stripePaymentIntentId: null,
        stripeCustomerId: null,
        amountTotalCents: trueOrderTotalCents,
        currency: "usd",
        paymentIsPaid: false,
        customerEmail: normalizeEmail(body.customerEmail!),
        resolvedCustomerName: addr.name,
        customerPhone: null,
        resolvedAddr: {
          name: addr.name, line1: addr.line1, line2: addr.line2 ?? null,
          city: addr.city, state: addr.state ?? null, postal: addr.postal, country: addr.country,
          taxIdCiphertext, taxIdLast4: taxIdLast4Value,
        },
        metaItems: validatedItems.map((i) => ({
          productId: i.productId,
          optionId: i.optionId ?? null,
          price: i.price!,
          fulfillmentType: i.fulfillmentType,
        })),
        productNameMap,
        optionLabelMap,
        feeBreakdown: Object.keys(fees).length > 0 ? fees : null,
        // The same discount record a paid session carries to the webhook, so a
        // referral or coupon is recorded the same way when credit covers the order.
        discountMeta: discountAmountCents > 0
          ? (decodeDiscountMeta(discountMetadata) ?? { source: "campaign", amountCents: discountAmountCents, subtotalBeforeCents: itemsSubtotalCents })
          : null,
        shippingInsuranceAccepted: !!body.shippingInsurance,
        shippingInsuranceDeclinedAcknowledged: !!body.shippingInsuranceDeclinedAcknowledged,
        merchandiseSubtotalCents: itemsSubtotalCents,
        isManualCapture: false, // zero-balance orders are fully settled at creation — never a pending authorization
        capturePaymentMethod: null,
        latestStripeStatus: null,
        authorizationExpiresAt: null,
        sourcingRequestId,
        sourcingCreditAppliedCents: sourcingCreditApplied,
        storeCreditId: storeCreditRowId,
        storeCreditUsedCents: storeCreditAppliedCents,
        storeCreditReservationRef,
        stripeAmountCents: 0,
        reservationId: verifiedReservationId,
        reservationDepositCreditCents: reservationDepositCents,
      });
    } catch (err) {
      // No Stripe session exists for this path, so there's no expiry event to
      // ever release the reservation otherwise — release it explicitly here.
      if (storeCreditReservationRef) await releaseStoreCreditReservation(storeCreditReservationRef);
      console.error("[stripe/checkout] Zero-balance order finalization failed:", err);
      return NextResponse.json({ error: "This order could not be completed. Please try again." }, { status: 500 });
    }

    if (!finalizeResult) {
      if (storeCreditReservationRef) await releaseStoreCreditReservation(storeCreditReservationRef);
      return NextResponse.json({ error: "This order could not be completed. Please try again." }, { status: 500 });
    }

    await recordPlacedByCustomer(finalizeResult.orderId, await signedInCustomerIdForCheckout());

    if (sourcingRequestId && sourcingCreditApplied > 0) {
      await supabaseAdmin
        .from("sourcing_requests")
        .update({ credit_claimed_session_id: `zero-balance-${finalizeResult.orderId}`, updated_at: new Date().toISOString() })
        .eq("id", sourcingRequestId);
    }

    return NextResponse.json({
      zeroBalance: true,
      orderNumber: finalizeResult.orderNumber,
      redirectUrl: `${SITE_URL}/checkout/success?order_number=${encodeURIComponent(finalizeResult.orderNumber ?? "")}`,
    });
  }

  // ── Create Stripe coupon for discount + sourcing credit + reservation deposit + store credit ──
  // Stripe doesn't allow negative line items; combine all credits into one coupon.
  let stripeCouponId: string | null = null;
  const totalCouponCents = discountAmountCents + sourcingCreditApplied + reservationDepositCents + storeCreditAppliedCents;
  if (totalCouponCents > 0) {
    const hasDeposit = reservationDepositCents > 0;
    const hasDiscount = discountAmountCents > 0;
    const hasSourceCredit = sourcingCreditApplied > 0;
    const hasStoreCredit = storeCreditAppliedCents > 0;
    const parts = [
      hasDiscount ? "Discount" : null,
      hasSourceCredit ? "Sourcing Credit" : null,
      hasStoreCredit ? "Store Credit" : null,
      hasDeposit ? "Deposit" : null,
    ].filter(Boolean);
    const couponName = parts.length > 0 ? parts.join(" + ") : "Discount";
    try {
      const coupon = await stripe.coupons.create({
        amount_off: totalCouponCents,
        currency: "usd",
        duration: "once",
        name: couponName,
      });
      stripeCouponId = coupon.id;
    } catch (err) {
      // Release the store-credit reservation before failing — otherwise the
      // balance stays locked with no checkout session to ever redeem or expire it.
      if (storeCreditReservationRef) await releaseStoreCreditReservation(storeCreditReservationRef);
      const message = err instanceof Error ? err.message : String(err);
      console.error("[stripe/checkout] coupon creation failed:", message);
      return NextResponse.json({ error: `Stripe error: ${message}` }, { status: 500 });
    }
  }

  // ── Build metadata ────────────────────────────────────────────────────────────
  // Campaign event session metadata — compact, stays well within Stripe's 500-char limit
  const campaignEventMetadata: Record<string, string> = {};
  if (anyCampaignEventApplied) {
    campaignEventMetadata.ce_applied = "1";
    // Encode up to 5 campaign event IDs (UUIDs are 36 chars; 5 × 37 = 185 chars)
    campaignEventMetadata.ce_ids = [...appliedCampaignEventIds].slice(0, 5).join(",");
    campaignEventMetadata.ce_allow_stack = allAppliedAllowStack ? "1" : "0";
  }

  const itemMetadata = encodeCheckoutItems(
    validatedItems.map((i) => ({
      productId: i.productId,
      optionId: i.optionId ?? null,
      price: i.price!,
      fulfillmentType: i.fulfillmentType,
    }))
  );

  // Also encode the customer email for webhook use
  const emailMetadata: Record<string, string> = {};
  if (body.customerEmail) {
    emailMetadata.cust_email = normalizeEmail(body.customerEmail);
  }
  // Signed-in account (resolved server-side from the session cookie, never
  // from the request body) so the webhook can associate the order.
  Object.assign(emailMetadata, accountMetadata(await signedInCustomerIdForCheckout()));

  // Sourcing credit metadata (for webhook to commit the ledger row)
  const sourcingMetadata: Record<string, string> = {};
  if (sourcingRequestId && sourcingCreditApplied > 0) {
    sourcingMetadata.sourcing_request_id = sourcingRequestId;
    sourcingMetadata.sourcing_credit_applied_cents = String(sourcingCreditApplied);
  }

  // Insurance acknowledgement metadata (for webhook → orders table)
  const insuranceMeta: Record<string, string> = {};
  if (body.shippingInsurance) {
    insuranceMeta.ins_accepted = "1";
  } else if (body.shippingInsuranceDeclinedAcknowledged) {
    insuranceMeta.ins_declined_ack = "1";
  }

  // Shipping address metadata (for webhook — customer won't re-enter on Stripe)
  const addrMetadata: Record<string, string> = {
    ship_name: addr.name,
    ship_line1: addr.line1,
    ship_city: addr.city,
    ship_postal: addr.postal,
    ship_country: addr.country,
    ...(addr.line2 ? { ship_line2: addr.line2 } : {}),
    ...(addr.state ? { ship_state: addr.state } : {}),
    ...(taxIdCiphertext ? { ship_tax_id_enc: taxIdCiphertext, ship_tax_id_last4: taxIdLast4Value! } : {}),
  };

  // Store credit metadata — distinct keys from the promotional-discount ones
  // above, so the webhook (and any reporting) can never conflate the two.
  const storeCreditSessionMetadata: Record<string, string> = {};
  if (storeCreditAppliedCents > 0 && storeCreditRowId && storeCreditReservationRef) {
    storeCreditSessionMetadata.store_credit_id = storeCreditRowId;
    storeCreditSessionMetadata.store_credit_reservation_ref = storeCreditReservationRef;
    storeCreditSessionMetadata.store_credit_applied_cents = String(storeCreditAppliedCents);
  }

  let session: Awaited<ReturnType<typeof stripe.checkout.sessions.create>>;
  try {
    const taxMeta: Record<string, string> = {};
    if (taxCalculationId) {
      taxMeta.tax_calculation_id = taxCalculationId;
    }

    session = await stripe.checkout.sessions.create({
      mode: "payment",
      currency: "usd",
      // Sourced for You uses the same payment method selection as Ship Now — card
      // or BNPL are both authorize-then-capture capable (verified per-method).
      payment_method_types: paymentMethod === "bnpl" ? ACTIVE_BNPL_METHODS : ["card"],
      payment_intent_data: { capture_method: "manual" },
      ...(body.customerEmail ? { customer_email: normalizeEmail(body.customerEmail) } : {}),
      line_items: lineItems,
      success_url: `${SITE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/checkout/cancel`,
      consent_collection: { terms_of_service: "required" },
      custom_text: {
        terms_of_service_acceptance: {
          message:
            "I agree to the [Store Policy](https://www.bingbingjade.com/policy) and [FAQ](https://www.bingbingjade.com/faq).",
        },
      },
      ...(stripeCouponId ? { discounts: [{ coupon: stripeCouponId }] } : {}),
      metadata: {
        ...itemMetadata,
        ...discountMetadata,
        ...emailMetadata,
        ...sourcingMetadata,
        ...addrMetadata,
        ...taxMeta,
        ...campaignEventMetadata,
        ...insuranceMeta,
        ...storeCreditSessionMetadata,
        ...reservationMetadata,
        payment_method: paymentMethod,
        capture_mode: "manual",
      },
    });
  } catch (err) {
    // Release the store-credit reservation before failing — no Checkout
    // Session exists to ever redeem or expire it otherwise.
    if (storeCreditReservationRef) await releaseStoreCreditReservation(storeCreditReservationRef);
    const message = err instanceof Error ? err.message : String(err);
    console.error("[stripe/checkout] session creation failed:", message);
    if (
      message.includes("payment_method_types") ||
      message.includes("not supported")
    ) {
      return NextResponse.json(
        { error: "One or more installment payment methods are not available in your region. Please use Standard payment." },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: `Stripe error: ${message}` }, { status: 500 });
  }

  // Update the sourcing credit lock with the actual session ID
  if (sourcingRequestId && sourcingCreditApplied > 0) {
    await supabaseAdmin
      .from("sourcing_requests")
      .update({ credit_claimed_session_id: session.id, updated_at: new Date().toISOString() })
      .eq("id", sourcingRequestId);
  }

  return NextResponse.json({ url: session.url });
}
