/**
 * Discount validation engine — single source of truth for all discount logic.
 *
 * Rules enforced here:
 *  - Exactly one discount source per order (no stacking)
 *  - Tiered discount: subtotal ≥ $150 → $20, < $150 → $10
 *  - Subtotal is always computed BEFORE the discount is applied
 *  - Welcome discount: new customers only, one-time, requires email subscription
 *  - Referral discount: new customers only, no self-referral, one per referred email
 *  - Campaign discount: configurable, optional new-customer restriction, expiry, caps
 *  - All validation is server-side; clients never control discount amounts
 *
 * This module must only be imported in server-side code (API routes, lib/).
 */

import { supabaseAdmin } from "./supabase-admin";
import { getCouponEffectiveStatus } from "./coupon-status";

// ── Tiered discount thresholds ────────────────────────────────────────────────

export const TIER_HIGH_THRESHOLD_CENTS = 15000; // $150.00
export const TIER_HIGH_DISCOUNT_CENTS  = 2000;  // $20.00
export const TIER_LOW_DISCOUNT_CENTS   = 1000;  // $10.00

/**
 * Compute the tiered discount amount for a given subtotal.
 * Subtotal must be BEFORE any discount is applied.
 */
export function computeTieredDiscountCents(subtotalCents: number): number {
  return subtotalCents >= TIER_HIGH_THRESHOLD_CENTS
    ? TIER_HIGH_DISCOUNT_CENTS
    : TIER_LOW_DISCOUNT_CENTS;
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type DiscountSource = "welcome" | "referral" | "campaign" | "campaign_event" | "store_credit";

export interface DiscountResult {
  valid: true;
  source: DiscountSource;
  discountAmountCents: number;
  subtotalBeforeDiscountCents: number;
  displayMessage: string;
  // For webhook to commit the discount:
  campaignId?: string;
  campaignEventId?: string; // for campaign_event source — no redemption tracking needed
  referrerCustomerId?: string;
  referralCode?: string;
  subscriberCouponCode?: string; // welcome coupon code used
}

export interface DiscountInvalid {
  valid: false;
  error: string;
}

export type DiscountValidation = DiscountResult | DiscountInvalid;

/**
 * Returned when a code is customer-specific (welcome, referral, personal
 * coupon) but no checkout email was supplied yet. These benefits are bound to
 * an email, so they are never granted without one — otherwise the hosted
 * Stripe checkout (where the email can be typed after the code) would skip the
 * ownership and first-order checks.
 */
export const EMAIL_REQUIRED_FOR_CODE = "Enter your email first — this code is linked to a specific email address.";

/**
 * Security (2026-12-15 remediation): customer-specific monetary credit is never
 * granted because someone typed an email address. The legacy referral balance
 * (customers.store_credit_balance) used to be auto-applied by matching the
 * checkout email — and was never deducted afterwards — so it is no longer
 * applied at checkout. Balances are left untouched; see
 * docs/security-remediation.md §Credits for how it can be redeemed.
 */
export const LEGACY_CREDIT_AUTO_APPLY_ENABLED = false;
export const EMAIL_ONLY_WELCOME_ENABLED = false;

// ── Email normalisation ───────────────────────────────────────────────────────

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// ── Self-referral ─────────────────────────────────────────────────────────────

export const SELF_REFERRAL_ERROR = "You cannot use your own referral code.";

/**
 * True when the person using a referral code is the code's owner: the same
 * customer record, their main email, or any other email saved on their
 * record. Throws if it can't check, so callers can refuse rather than guess.
 */
export async function isSelfReferral(
  referrerCustomerId: string,
  who: { email?: string | null; customerId?: string | null },
): Promise<boolean> {
  if (who.customerId && who.customerId === referrerCustomerId) return true;
  const email = who.email ? normalizeEmail(who.email) : "";
  if (!email) return false;
  const [main, extra] = await Promise.all([
    supabaseAdmin.from("customers").select("customer_email").eq("id", referrerCustomerId).maybeSingle(),
    supabaseAdmin.from("customer_emails").select("email").eq("customer_id", referrerCustomerId),
  ]);
  if (main.error || extra.error) throw new Error(`self-referral check failed: ${(main.error ?? extra.error)!.message}`);
  const owned = [main.data?.customer_email, ...((extra.data ?? []) as { email: string | null }[]).map((e) => e.email)];
  return owned.some((e) => !!e && normalizeEmail(e) === email);
}

// ── Subscriber coupon code generation & assignment ────────────────────────────

/** Generate a 6-character alphanumeric coupon code (uppercase, no ambiguous chars). */
export function generateSubscriberCouponCode(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 32 chars — no 0/O/1/I/L
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const crypto = require("crypto") as typeof import("crypto");
  const bytes: Buffer = crypto.randomBytes(6);
  let code = "";
  for (const byte of bytes) {
    code += chars[byte % chars.length]; // 256 % 32 === 0, no modulo bias
  }
  return code;
}

/**
 * Assign a unique 6-digit coupon code to a new subscriber (by DB id).
 * Retries on collision. Returns the code and expiry.
 */
export async function assignSubscriberCoupon(
  subscriberId: string
): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateSubscriberCouponCode();
    const { error } = await supabaseAdmin
      .from("email_subscribers")
      .update({
        welcome_coupon_code: code,
        welcome_coupon_expires_at: expiresAt.toISOString(),
      })
      .eq("id", subscriberId)
      .is("welcome_coupon_code", null); // only assign if not already set

    if (!error) return { code, expiresAt };
    // On unique-violation (collision), retry
  }

  throw new Error("Failed to assign subscriber coupon after retries.");
}

/** Build an abuse-detection fingerprint from order shipping data. */
export function buildShippingFingerprint(
  phone: string | null | undefined,
  city: string | null | undefined,
  postal: string | null | undefined,
  country: string | null | undefined
): string | null {
  const parts = [
    (phone ?? "").replace(/\D/g, "").slice(-10),
    (city ?? "").trim().toLowerCase(),
    (postal ?? "").trim().toLowerCase(),
    (country ?? "").trim().toUpperCase(),
  ];
  // Require at least phone or city+postal to be meaningful
  if (!parts[0] && !parts[1] && !parts[2]) return null;
  return parts.join("|");
}

// ── Welcome discount ──────────────────────────────────────────────────────────

async function validateWelcomeDiscount(
  email: string,
  subtotalCents: number
): Promise<DiscountValidation> {
  // 1. Check subscriber record exists and hasn't already been redeemed
  const { data: subscriber } = await supabaseAdmin
    .from("email_subscribers")
    .select("id, welcome_discount_redeemed_at, welcome_coupon_code, welcome_coupon_expires_at")
    .eq("email", email)
    .maybeSingle();

  if (!subscriber) {
    return { valid: false, error: "Email is not subscribed to our newsletter." };
  }
  if (subscriber.welcome_discount_redeemed_at) {
    return { valid: false, error: "Welcome discount has already been used." };
  }
  // New subscribers have a coupon code — they must enter it explicitly
  if (subscriber.welcome_coupon_code) {
    return { valid: false, error: "Enter your welcome coupon code to apply your discount." };
  }

  // 2. Check customer record: must have no prior paid orders
  const { data: customer } = await supabaseAdmin
    .from("customers")
    .select("id, paid_order_count, welcome_discount_redeemed_at")
    .eq("customer_email", email)
    .maybeSingle();

  if (customer) {
    if (customer.paid_order_count > 0) {
      return { valid: false, error: "Welcome discount is only available for first-time customers." };
    }
    if (customer.welcome_discount_redeemed_at) {
      return { valid: false, error: "Welcome discount has already been used." };
    }
  }

  const discountAmountCents = computeTieredDiscountCents(subtotalCents);
  return {
    valid: true,
    source: "welcome",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage: discountAmountCents === TIER_HIGH_DISCOUNT_CENTS
      ? "Welcome offer applied — $20 off your first order"
      : "Welcome offer applied — $10 off your first order",
  };
}

// ── Referral discount ─────────────────────────────────────────────────────────

async function validateReferralDiscount(
  referralCode: string,
  referredEmail: string | null,
  subtotalCents: number,
  verifiedCustomerId: string | null = null,
): Promise<DiscountValidation> {
  // 1. Look up the owner of this referral code
  const { data: referrer } = await supabaseAdmin
    .from("customers")
    .select("id, customer_email, referral_code")
    .eq("referral_code", referralCode)
    .maybeSingle();

  if (!referrer) {
    return { valid: false, error: "Invalid referral code." };
  }

  if (!referredEmail) {
    return { valid: false, error: EMAIL_REQUIRED_FOR_CODE };
  }

  {
    // 2. No self-referrals: not the owner's account, main email or other emails
    let self: boolean;
    try {
      self = await isSelfReferral(referrer.id, { email: referredEmail, customerId: verifiedCustomerId });
    } catch (e) {
      console.error("[discount]", e instanceof Error ? e.message : e);
      return { valid: false, error: "We couldn't check this referral code. Please try again." };
    }
    if (self) return { valid: false, error: SELF_REFERRAL_ERROR };

    // 3. Referred email must have no prior paid orders
    const { data: referredCustomer } = await supabaseAdmin
      .from("customers")
      .select("id, paid_order_count")
      .eq("customer_email", referredEmail)
      .maybeSingle();

    if (referredCustomer && referredCustomer.paid_order_count > 0) {
      return { valid: false, error: "Referral discount is only available for first-time customers." };
    }

    // 4. No existing active referral for this code + referred email
    const { data: existingReferral } = await supabaseAdmin
      .from("referrals")
      .select("id, status")
      .eq("referral_code", referralCode)
      .eq("referred_customer_email", referredEmail)
      .neq("status", "cancelled")
      .maybeSingle();

    if (existingReferral) {
      return { valid: false, error: "This referral code has already been used for your email." };
    }
  }

  const discountAmountCents = computeTieredDiscountCents(subtotalCents);
  return {
    valid: true,
    source: "referral",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage: discountAmountCents === TIER_HIGH_DISCOUNT_CENTS
      ? "Referral discount applied — $20 off"
      : "Referral discount applied — $10 off",
    referrerCustomerId: referrer.id,
    referralCode,
  };
}

// ── Subscriber welcome coupon ─────────────────────────────────────────────────

async function validateSubscriberCoupon(
  code: string,
  customerEmail: string | null,
  subtotalCents: number
): Promise<DiscountValidation> {
  const { data: subscriber } = await supabaseAdmin
    .from("email_subscribers")
    .select("id, email, welcome_coupon_code, welcome_coupon_expires_at, welcome_discount_redeemed_at")
    .eq("welcome_coupon_code", code.trim())
    .maybeSingle();

  if (!subscriber) return { valid: false, error: "Invalid discount code." };

  // The welcome coupon belongs to the subscriber's email: never granted without one.
  if (!customerEmail) return { valid: false, error: EMAIL_REQUIRED_FOR_CODE };

  // Verify the coupon belongs to that subscriber (prevents sharing)
  if (normalizeEmail(subscriber.email) !== customerEmail) {
    return { valid: false, error: "This coupon is registered to a different email." };
  }

  if (subscriber.welcome_discount_redeemed_at) {
    return { valid: false, error: "This welcome coupon has already been used." };
  }

  if (subscriber.welcome_coupon_expires_at && new Date(subscriber.welcome_coupon_expires_at) < new Date()) {
    return { valid: false, error: "This welcome coupon has expired." };
  }

  // If email is provided, check first-time customer status
  if (customerEmail) {
    const { data: customer } = await supabaseAdmin
      .from("customers")
      .select("id, paid_order_count")
      .eq("customer_email", customerEmail)
      .maybeSingle();

    if (customer && customer.paid_order_count > 0) {
      return { valid: false, error: "Welcome coupon is only available for first-time customers." };
    }
  }

  const discountAmountCents = computeTieredDiscountCents(subtotalCents);
  return {
    valid: true,
    source: "welcome",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage:
      discountAmountCents === TIER_HIGH_DISCOUNT_CENTS
        ? "Welcome coupon applied — $20 off your first order"
        : "Welcome coupon applied — $10 off your first order",
    subscriberCouponCode: code.trim(),
  };
}

// ── Campaign event coupon discount ────────────────────────────────────────────

async function validateCampaignEventDiscount(
  code: string,
  subtotalCents: number
): Promise<DiscountValidation> {
  const upperCode = code.trim().toUpperCase();
  const now = new Date().toISOString();

  const { data: campaign } = await supabaseAdmin
    .from("campaign_events")
    .select("id, name, slug, status, discount_type, discount_value, starts_at, ends_at")
    .eq("coupon_code", upperCode)
    .maybeSingle();

  if (!campaign) return { valid: false, error: "Invalid discount code." };
  if (campaign.status !== "active") {
    return { valid: false, error: "This campaign event is not currently active." };
  }
  if (campaign.starts_at && new Date(campaign.starts_at) > new Date(now)) {
    return { valid: false, error: "This campaign event has not started yet." };
  }
  if (campaign.ends_at && new Date(campaign.ends_at) < new Date(now)) {
    return { valid: false, error: "This campaign event has ended." };
  }
  if (!campaign.discount_type || campaign.discount_value == null) {
    return { valid: false, error: "This campaign code does not include a discount." };
  }

  let discountAmountCents: number;
  if (campaign.discount_type === "percent") {
    discountAmountCents = Math.round(subtotalCents * (campaign.discount_value / 100));
  } else {
    discountAmountCents = Math.round(campaign.discount_value * 100);
  }
  discountAmountCents = Math.min(discountAmountCents, subtotalCents);

  return {
    valid: true,
    source: "campaign_event",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage: `${campaign.name} — $${(discountAmountCents / 100).toFixed(2)} off`,
    campaignEventId: campaign.id,
  };
}

// ── Campaign coupon discount ──────────────────────────────────────────────────

async function validateCampaignDiscount(
  code: string,
  customerEmail: string | null,
  subtotalCents: number,
  verifiedCustomerId: string | null = null
): Promise<DiscountValidation> {
  const upperCode = code.trim().toUpperCase();

  // 1. Look up the campaign
  const { data: campaign } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("*")
    .eq("code", upperCode)
    .maybeSingle();

  if (!campaign) {
    return { valid: false, error: "Invalid discount code." };
  }

  // 2. Effective status (lib/coupon-status) — the same rules the admin UI and
  //    emails use. Expiry is checked against the server clock right now, so an
  //    expired coupon is refused even if its `active` flag is still true.
  const { count: globalCount } = await supabaseAdmin
    .from("coupon_redemptions")
    .select("id", { count: "exact", head: true })
    .eq("campaign_id", campaign.id)
    .neq("status", "cancelled");

  const status = getCouponEffectiveStatus({
    active: campaign.active,
    starts_at: campaign.starts_at,
    ends_at: campaign.ends_at,
    max_total_redemptions: campaign.max_total_redemptions,
    redemption_count: globalCount ?? 0,
  });
  if (status === "redeemed") {
    return { valid: false, error: "This discount code has reached its usage limit." };
  }
  if (status === "inactive") {
    return { valid: false, error: "This discount code is no longer active." };
  }
  if (status === "expired") {
    return { valid: false, error: "This discount code has expired." };
  }
  if (status === "scheduled") {
    return { valid: false, error: "This discount code is not yet active." };
  }

  // 2b. Personal coupons (customer_email set) belong to one customer: the
  //     checkout email must be the one the code was issued to, or the
  //     verified signed-in customer must own it (customer_id, which survives
  //     an approved email change). General campaigns are unaffected.
  if (campaign.customer_email) {
    const ownedByVerifiedCustomer =
      !!verifiedCustomerId && !!campaign.customer_id && campaign.customer_id === verifiedCustomerId;
    if (!ownedByVerifiedCustomer) {
      if (!customerEmail) return { valid: false, error: EMAIL_REQUIRED_FOR_CODE };
      if (normalizeEmail(campaign.customer_email) !== customerEmail) {
        return { valid: false, error: "This code is registered to a different email address." };
      }
    }
  }

  // 3. New customers only check (skip when email unknown)
  if (campaign.new_customers_only && customerEmail) {
    const { data: customer } = await supabaseAdmin
      .from("customers")
      .select("id, paid_order_count")
      .eq("customer_email", customerEmail)
      .maybeSingle();
    if (customer && customer.paid_order_count > 0) {
      return { valid: false, error: "This discount code is only available for first-time customers." };
    }
  }

  // 4. Minimum order amount check
  if (campaign.minimum_order_amount != null) {
    const minCents = Math.round(campaign.minimum_order_amount * 100);
    if (subtotalCents < minCents) {
      return {
        valid: false,
        error: `This code requires a minimum order of $${campaign.minimum_order_amount.toFixed(2)}.`,
      };
    }
  }

  // 5. Per-customer redemption count (skip when email unknown)
  if (customerEmail) {
    const { count: perCustomerCount } = await supabaseAdmin
      .from("coupon_redemptions")
      .select("id", { count: "exact", head: true })
      .eq("campaign_id", campaign.id)
      .eq("customer_email", customerEmail)
      .neq("status", "cancelled");

    if ((perCustomerCount ?? 0) >= campaign.max_redemptions_per_customer) {
      return { valid: false, error: "You have already used this discount code." };
    }
  }

  // 6. Global cap — already enforced by the effective status above.

  // 7. Calculate discount amount
  let discountAmountCents: number;
  if (campaign.discount_type === "tiered") {
    discountAmountCents = computeTieredDiscountCents(subtotalCents);
  } else if (campaign.discount_type === "percent" && campaign.discount_value != null) {
    discountAmountCents = Math.round(subtotalCents * (campaign.discount_value / 100));
  } else if (campaign.discount_type === "fixed" && campaign.discount_value != null) {
    discountAmountCents = Math.round(campaign.discount_value * 100);
  } else {
    return { valid: false, error: "Invalid discount configuration." };
  }

  // Cap discount at subtotal to prevent negative totals
  discountAmountCents = Math.min(discountAmountCents, subtotalCents);

  return {
    valid: true,
    source: "campaign",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage: `${campaign.name} discount applied — $${(discountAmountCents / 100).toFixed(2)} off`,
    campaignId: campaign.id,
  };
}

// ── Store credit ──────────────────────────────────────────────────────────────

async function validateStoreCreditDiscount(
  email: string,
  subtotalCents: number
): Promise<DiscountValidation> {
  const { data: customer } = await supabaseAdmin
    .from("customers")
    .select("id, store_credit_balance")
    .eq("customer_email", email)
    .maybeSingle();

  if (!customer || customer.store_credit_balance <= 0) {
    return { valid: false, error: "No store credit available for this email." };
  }

  const creditCents = Math.round(customer.store_credit_balance * 100);
  // Cap at subtotal (cannot reduce total below $0)
  const discountAmountCents = Math.min(creditCents, subtotalCents);

  return {
    valid: true,
    source: "store_credit",
    discountAmountCents,
    subtotalBeforeDiscountCents: subtotalCents,
    displayMessage: `$${(discountAmountCents / 100).toFixed(2)} store credit applied`,
  };
}

// ── Main validation entry point ───────────────────────────────────────────────

/**
 * Validate and compute the best applicable discount for a checkout.
 *
 * Priority:
 *   1. Campaign code (user explicitly provided)
 *   2. Referral code (user explicitly provided)
 *   3. (disabled) legacy store credit — was auto-applied by typed email
 *   4. Welcome discount (auto-applied if no code and eligible; legacy
 *      subscribers without a code only — every current subscriber has one)
 *
 * IMPORTANT: This function only READS from the database.
 * It does NOT write any redemption records — that happens in the Stripe webhook.
 */
export async function validateDiscount(params: {
  customerEmail: string | null;
  discountCode?: string | null;
  subtotalCents: number;
  /** Customer id from a verified customer session (never from the request body). */
  verifiedCustomerId?: string | null;
}): Promise<DiscountValidation> {
  const email = params.customerEmail ? normalizeEmail(params.customerEmail) : null;
  const code = params.discountCode?.trim();
  const { subtotalCents } = params;

  if (subtotalCents <= 0) {
    return { valid: false, error: "Cart is empty." };
  }

  if (code) {
    // 1. Try referral code (8-char codes in customers.referral_code)
    const referralResult = await validateReferralDiscount(code, email, subtotalCents, params.verifiedCustomerId ?? null);
    if (referralResult.valid) return referralResult;

    // 2. Try subscriber welcome coupon (6-char code in email_subscribers)
    const subscriberResult = await validateSubscriberCoupon(code, email, subtotalCents);
    if (subscriberResult.valid) return subscriberResult;

    // 3. Try campaign event coupon (holiday/event sale codes)
    const campaignEventResult = await validateCampaignEventDiscount(code, subtotalCents);
    if (campaignEventResult.valid) return campaignEventResult;

    // 4. Try campaign coupon (coupon_campaigns table)
    const campaignResult = await validateCampaignDiscount(code, email, subtotalCents, params.verifiedCustomerId ?? null);
    if (campaignResult.valid) return campaignResult;

    // A customer-specific code was recognised but needs the email first.
    if (!email && [referralResult, subscriberResult, campaignResult].some((r) => !r.valid && r.error === EMAIL_REQUIRED_FOR_CODE)) {
      return { valid: false, error: EMAIL_REQUIRED_FOR_CODE };
    }

    // None matched — return campaign error (most descriptive)
    return campaignResult;
  }

  if (!email) {
    return { valid: false, error: "A discount code is required." };
  }

  // No explicit code — legacy referral credit is no longer auto-applied by
  // email (see LEGACY_CREDIT_AUTO_APPLY_ENABLED); try the welcome discount.
  if (LEGACY_CREDIT_AUTO_APPLY_ENABLED) {
    const creditResult = await validateStoreCreditDiscount(email, subtotalCents);
    if (creditResult.valid) return creditResult;
  }

  // Email-only welcome discount (legacy subscribers created before welcome
  // codes existed) is also an ownership-by-typed-email benefit: disabled.
  // 0 such subscribers were unredeemed on 2026-12-15; everyone else has a code.
  if (EMAIL_ONLY_WELCOME_ENABLED) return validateWelcomeDiscount(email, subtotalCents);
  return { valid: false, error: "A discount code is required." };
}

// ── Post-payment: commit discount to DB ───────────────────────────────────────

/**
 * Commit a validated discount to the database after payment succeeds.
 * Called from the Stripe webhook — must be idempotent.
 * Returns the IDs of created records for linking to the order.
 */
export async function commitDiscount(params: {
  source: DiscountSource;
  customerEmail: string;
  customerId: string | null;
  orderId: string;
  discountAmountCents: number;
  // Provided only for specific sources:
  campaignId?: string;
  referrerCustomerId?: string;
  referralCode?: string;
  // For welcome coupon — shipping fingerprint for abuse detection
  shippingFingerprint?: string | null;
}): Promise<{ couponRedemptionId?: string; referralId?: string; potentialAbuse?: boolean }> {
  const email = normalizeEmail(params.customerEmail);

  if (params.source === "welcome") {
    const now = new Date().toISOString();
    let potentialAbuse = false;

    // Abuse check: if we have a fingerprint, see if it already exists on a redeemed coupon
    if (params.shippingFingerprint) {
      const { data: abuseMatch } = await supabaseAdmin
        .from("email_subscribers")
        .select("id, email")
        .eq("used_fingerprint", params.shippingFingerprint)
        .not("welcome_discount_redeemed_at", "is", null)
        .neq("email", email)
        .maybeSingle();

      if (abuseMatch) {
        potentialAbuse = true;
        console.warn(
          `[discount] Potential coupon abuse: ${email} shares fingerprint with ${abuseMatch.email}`
        );
      }
    }

    // Mark subscriber as redeemed; store fingerprint
    await supabaseAdmin
      .from("email_subscribers")
      .update({
        welcome_discount_redeemed_at: now,
        ...(params.shippingFingerprint ? { used_fingerprint: params.shippingFingerprint } : {}),
      })
      .eq("email", email)
      .is("welcome_discount_redeemed_at", null);

    // Mark customer record if it exists
    if (params.customerId) {
      await supabaseAdmin
        .from("customers")
        .update({ welcome_discount_redeemed_at: now })
        .eq("id", params.customerId)
        .is("welcome_discount_redeemed_at", null);
    }
    return { potentialAbuse };
  }

  if (params.source === "campaign_event") {
    // Campaign events don't track per-redemption — no DB commit needed.
    // The event pricing is enforced at the sale page and checkout display level.
    return {};
  }

  if (params.source === "campaign" && params.campaignId) {
    // The order is already paid, so record the redemption even if a concurrent
    // checkout used the last slot (p_enforce_limits = false) — never lose a paid
    // order's record. The DB function still serializes on the campaign row.
    try {
      const couponRedemptionId = await recordCampaignRedemption({
        campaignId: params.campaignId,
        customerEmail: email,
        customerId: params.customerId,
        orderId: params.orderId,
        discountAmountCents: params.discountAmountCents,
        enforceLimits: false,
      });
      return { couponRedemptionId: couponRedemptionId ?? undefined };
    } catch (err) {
      // Same customer already has a live redemption (e.g. webhook retry) — the
      // existing record stands, as before.
      if (err instanceof CouponLimitError) return {};
      throw err;
    }
  }

  if (params.source === "referral" && params.referrerCustomerId && params.referralCode) {
    // Checkout already refuses an owner's own code. If one gets through anyway,
    // keep the record but cancelled, so no reward is ever paid for it.
    let self = true;
    try {
      self = await isSelfReferral(params.referrerCustomerId, { email, customerId: params.customerId });
    } catch (e) {
      console.error("[discount] referral recorded as cancelled:", e instanceof Error ? e.message : e);
    }
    if (self) console.warn(`[discount] Self-referral on order ${params.orderId}: referral recorded as cancelled, no reward will be paid.`);
    const { data: referral } = await supabaseAdmin
      .from("referrals")
      .insert({
        referrer_customer_id: params.referrerCustomerId,
        referral_code: params.referralCode,
        referred_customer_email: email,
        referred_order_id: params.orderId,
        status: self ? "cancelled" : "pending",
        discount_amount_cents: params.discountAmountCents,
      })
      .select("id")
      .single();

    return { referralId: referral?.id };
  }

  // store_credit: deduction is handled in the checkout route before session creation
  // (balance is reduced when the Stripe session is confirmed in the webhook)
  return {};
}

// ── Campaign redemption (race-safe) ───────────────────────────────────────────

export class CouponLimitError extends Error {
  constructor(public readonly kind: "total" | "customer") {
    super(kind === "total" ? "This coupon has reached its usage limit." : "This customer has already used this coupon.");
  }
}

/**
 * Insert a coupon_redemptions row through redeem_coupon_campaign()
 * (migration_137), which locks the campaign row so concurrent redemptions
 * cannot both pass the usage-limit check.
 *
 * enforceLimits = true  → throws CouponLimitError instead of exceeding a limit
 * enforceLimits = false → paid orders: always record (still serialized)
 *
 * Falls back to a plain insert only if the function doesn't exist yet
 * (migration not applied), so checkout keeps working during a deploy.
 */
export async function recordCampaignRedemption(params: {
  campaignId: string;
  customerEmail: string;
  customerId: string | null;
  orderId: string | null;
  discountAmountCents: number;
  enforceLimits: boolean;
}): Promise<string | null> {
  const { data, error } = await supabaseAdmin.rpc("redeem_coupon_campaign", {
    p_campaign_id: params.campaignId,
    p_customer_email: normalizeEmail(params.customerEmail),
    p_customer_id: params.customerId,
    p_order_id: params.orderId,
    p_discount_amount_cents: params.discountAmountCents,
    p_enforce_limits: params.enforceLimits,
  });

  if (!error) return (data as string | null) ?? null;

  const msg = `${error.message ?? ""}`;
  if (msg.includes("COUPON_LIMIT_REACHED")) throw new CouponLimitError("total");
  if (msg.includes("COUPON_CUSTOMER_LIMIT_REACHED") || (error as { code?: string }).code === "23505") {
    throw new CouponLimitError("customer");
  }

  const missingFn = (error as { code?: string }).code === "PGRST202" || /could not find the function/i.test(msg);
  if (!missingFn) throw new Error(msg || "Failed to record coupon redemption.");

  console.warn("[discount] redeem_coupon_campaign() missing — apply migration_137. Falling back to plain insert.");
  const { data: row, error: insErr } = await supabaseAdmin
    .from("coupon_redemptions")
    .insert({
      campaign_id: params.campaignId,
      customer_email: normalizeEmail(params.customerEmail),
      customer_id: params.customerId,
      order_id: params.orderId,
      discount_amount_cents: params.discountAmountCents,
      status: "confirmed",
    })
    .select("id")
    .single();
  if (insErr) {
    if ((insErr as { code?: string }).code === "23505") throw new CouponLimitError("customer");
    throw new Error(insErr.message);
  }
  return row?.id ?? null;
}

// ── Post-delivery: issue referral rewards ─────────────────────────────────────

/**
 * Tiered referral reward based on the referred order's total.
 *   < $500      → $10
 *   $500–$999   → $20
 *   $1000–$1999 → $30
 *   $2000+      → $50
 */
export function getReferralRewardDollars(orderAmountCents: number): number {
  if (orderAmountCents >= 200000) return 50;
  if (orderAmountCents >= 100000) return 30;
  if (orderAmountCents >= 50000)  return 20;
  return 10;
}

/**
 * Called when an order's status changes to "delivered".
 * Issues tiered store credit to the referrer based on the order amount.
 * Idempotent: checks status before issuing credit.
 *
 * Returns { referrerCustomerId, rewardDollars } if a reward was issued, null otherwise.
 */
export async function processReferralRewardOnDelivery(
  orderId: string,
  referralId: string,
  orderAmountCents: number
): Promise<{ referrerCustomerId: string; rewardDollars: number } | null> {
  const { data: referral } = await supabaseAdmin
    .from("referrals")
    .select("id, status, referrer_customer_id, discount_amount_cents")
    .eq("id", referralId)
    .eq("referred_order_id", orderId)
    .maybeSingle();

  if (!referral) return null;
  if (referral.status === "rewarded") return null;
  if (referral.status === "cancelled") return null;

  // Never pay a referrer for their own order. Checked against the order as
  // placed, not just the email typed at checkout.
  const { data: placed, error: placedError } = await supabaseAdmin
    .from("orders")
    .select("customer_id, customer_email")
    .eq("id", orderId)
    .maybeSingle();
  let self: boolean;
  try {
    if (placedError || !placed) throw new Error(placedError?.message ?? "order not found");
    self = await isSelfReferral(referral.referrer_customer_id, { email: placed.customer_email, customerId: placed.customer_id });
  } catch (e) {
    // Can't confirm it's a real referral: pay nothing now and leave it pending.
    console.error(`[discount] Referral reward for order ${orderId} not paid:`, e instanceof Error ? e.message : e);
    return null;
  }
  if (self) {
    await supabaseAdmin.from("referrals").update({ status: "cancelled" }).eq("id", referralId).in("status", ["pending", "qualified"]);
    console.warn(`[discount] Self-referral on order ${orderId}: referral cancelled, no reward paid.`);
    return null;
  }

  const rewardDollars = getReferralRewardDollars(orderAmountCents);

  // Issue store credit to referrer
  await supabaseAdmin.from("store_credit_ledger").insert({
    customer_id: referral.referrer_customer_id,
    type: "referral_reward",
    amount: rewardDollars,
    order_id: orderId,
    referral_id: referralId,
    notes: `Referral reward for order ${orderId} ($${rewardDollars})`,
  });

  // Increment referrer's credit balance
  const { data: referrer } = await supabaseAdmin
    .from("customers")
    .select("id, store_credit_balance")
    .eq("id", referral.referrer_customer_id)
    .single();

  if (referrer) {
    await supabaseAdmin
      .from("customers")
      .update({
        store_credit_balance: (referrer.store_credit_balance ?? 0) + rewardDollars,
        updated_at: new Date().toISOString(),
      })
      .eq("id", referrer.id);
  }

  // Mark referral as rewarded
  await supabaseAdmin
    .from("referrals")
    .update({ status: "rewarded", credited_at: new Date().toISOString() })
    .eq("id", referralId)
    .in("status", ["pending", "qualified"]);

  return { referrerCustomerId: referral.referrer_customer_id, rewardDollars };
}

// ── Referral code generation ──────────────────────────────────────────────────

/**
 * Generate a unique referral code for a customer.
 * Uses uppercase alphanumeric, no ambiguous chars (0/O, 1/I/L).
 */
export function generateReferralCode(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
  let code = "";
  const arr = new Uint8Array(8);
  // Server-side: use Node.js crypto
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const crypto = require("crypto") as typeof import("crypto");
  crypto.getRandomValues
    ? crypto.getRandomValues(arr)
    : arr.forEach((_, i) => { arr[i] = Math.floor(Math.random() * 256); });
  for (const byte of arr) {
    code += chars[byte % chars.length];
  }
  return code;
}

/**
 * Assign a referral code to a customer if they don't already have one.
 * Retries on collision (extremely rare with 8-char codes from 32-char alphabet).
 * Returns the referral code.
 */
export async function ensureReferralCode(customerId: string): Promise<string> {
  // Check if already has one
  const { data: existing } = await supabaseAdmin
    .from("customers")
    .select("referral_code")
    .eq("id", customerId)
    .single();

  if (existing?.referral_code) return existing.referral_code;

  // Generate and assign (retry up to 5 times on collision)
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferralCode();
    const { error } = await supabaseAdmin
      .from("customers")
      .update({ referral_code: code, updated_at: new Date().toISOString() })
      .eq("id", customerId)
      .is("referral_code", null); // Only if still null (concurrent safety)

    if (!error) return code;
    // On unique_violation (code collision), retry
  }

  throw new Error("Failed to assign referral code after 5 attempts.");
}
