/**
 * Customer coupon lifecycle — server-side operations on coupon_campaigns that
 * must all agree with lib/coupon-status.ts:
 *
 *   - loading a coupon together with its live redemption count
 *   - building the email for a coupon (ONE builder for preview and send, fed
 *     only from the persisted row — never a date computed from "now")
 *   - sending an email: eligibility check, duplicate-send guard, delivery
 *     tracking that never touches ends_at / active / redemptions
 *   - intentional expiration changes, with an audit trail
 *
 * Server-only (uses the service-role client).
 */

import { supabaseAdmin } from "./supabase-admin";
import { logAudit } from "./audit";
import {
  buildCustomerCouponHtml,
  buildCustomerCouponReminderHtml,
  customerCouponReminderSubject,
  customerCouponSubject,
  sendCustomerCouponEmail,
  sendCustomerCouponReminderEmail,
} from "./discount-emails";
import {
  getCouponEffectiveStatus,
  getCouponEmailEligibility,
  type CouponEmailEligibility,
  type CouponEmailType,
  type CouponStatusInput,
} from "./coupon-status";

export const COUPON_AUDIT_ENTITY = "coupon_campaign";

/** Personal (non-giveaway) customer coupons are valid this long from creation. */
export const CUSTOMER_COUPON_VALID_DAYS = 90;

/**
 * The ends_at a new personal customer coupon gets. Called ONLY when a coupon
 * is created (and by the create-form preview, to show that same date before
 * the coupon exists). Never used for an existing coupon.
 */
export function defaultCustomerCouponExpiry(createdAt: Date = new Date()): string {
  return new Date(createdAt.getTime() + CUSTOMER_COUPON_VALID_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** How long a send claim blocks a second send of the same coupon. */
const SEND_LOCK_MS = 60 * 1000;

export type CouponPurpose = "thank_you" | "retention" | "giveaway" | "birthday";

export type CouponRow = CouponStatusInput & {
  id: string;
  code: string;
  name: string;
  discount_type: "fixed" | "percent" | "tiered";
  discount_value: number | null;
  minimum_order_amount?: number | null;
  customer_email: string | null;
  coupon_purpose: CouponPurpose | null;
  created_at: string;
  email_sent_at: string | null;
  last_email_sent_at: string | null;
  last_email_type: CouponEmailType | null;
  reminder1_sent_at: string | null;
  reminder2_sent_at: string | null;
  reminder_email_count: number | null;
  expiring_soon_email_count: number | null;
  email_send_lock_until: string | null;
};

export function couponDiscountLabel(c: { discount_type: string; discount_value: number | null }): string {
  if (c.discount_type === "tiered") return "$10/$20 off";
  if (c.discount_type === "percent") return `${c.discount_value}% off`;
  return `$${c.discount_value} off`;
}

/** Live (non-cancelled) redemption counts, keyed by campaign id. */
export async function getRedemptionCounts(ids: string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (ids.length === 0) return counts;
  const { data } = await supabaseAdmin
    .from("coupon_redemptions")
    .select("campaign_id")
    .in("campaign_id", ids)
    .neq("status", "cancelled");
  for (const r of (data ?? []) as { campaign_id: string }[]) {
    counts[r.campaign_id] = (counts[r.campaign_id] ?? 0) + 1;
  }
  return counts;
}

export async function loadCouponWithUsage(id: string): Promise<CouponRow | null> {
  const { data, error } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  const counts = await getRedemptionCounts([id]);
  return { ...(data as Omit<CouponRow, "redemption_count">), redemption_count: counts[id] ?? 0 };
}

// ── Email content ──────────────────────────────────────────────────────────────

export type CouponEmailContent = {
  subject: string;
  html: string;
  /** Exactly the persisted ends_at that the email displays (null = none shown). */
  expiresAt: string | null;
};

/**
 * Build the email for a coupon from its persisted row. Used by both the
 * preview endpoint and the sender, so what an admin previews is what the
 * customer receives. Pure with respect to the DB: reads nothing, writes nothing.
 */
export function buildCouponEmail(c: CouponRow, type: CouponEmailType): CouponEmailContent {
  const discountLabel = couponDiscountLabel(c);
  const expiresAt = c.ends_at ? new Date(c.ends_at) : null;

  if (type === "initial") {
    const purpose = c.coupon_purpose ?? "thank_you";
    return {
      subject: customerCouponSubject(purpose, c.code, discountLabel),
      html: buildCustomerCouponHtml({ couponCode: c.code, purpose, discountLabel, expiresAt, minimumOrderUsd: c.minimum_order_amount }),
      expiresAt: c.ends_at,
    };
  }

  const reminderNumber = type === "expiring_soon" ? 2 : 1;
  return {
    subject: customerCouponReminderSubject(reminderNumber),
    html: buildCustomerCouponReminderHtml({ couponCode: c.code, discountLabel, expiresAt, reminderNumber }),
    expiresAt: c.ends_at,
  };
}

// ── Sending ────────────────────────────────────────────────────────────────────

export type SendCouponEmailResult =
  | { ok: true; sentAt: string; coupon: CouponRow }
  | { ok: false; status: number; error: string; eligibility?: CouponEmailEligibility };

export function parseCouponEmailType(raw: unknown): CouponEmailType | null {
  // "reminder1"/"reminder2" are the names the older UI and cron used.
  if (raw === undefined || raw === null || raw === "" || raw === "initial") return "initial";
  if (raw === "reminder" || raw === "reminder1") return "reminder";
  if (raw === "expiring_soon" || raw === "reminder2") return "expiring_soon";
  return null;
}

/**
 * Send one coupon email. Order of operations:
 *   1. eligibility (coupon-status) — expired/inactive/redeemed/scheduled are refused
 *   2. atomically claim a short send lock — a double-click or a concurrent
 *      request finds the lock held and is refused, so only one email goes out
 *   3. send via Resend
 *   4. record delivery: email_sent_at (first initial send only — never
 *      overwritten), last_email_*, per-type counts/timestamps. ends_at, active,
 *      starts_at and redemptions are never part of this update.
 *   5. release the lock; audit-log the send
 */
export async function sendCouponEmail(
  id: string,
  type: CouponEmailType,
  opts: { actor: string; now?: Date; source?: "admin" | "cron" } = { actor: "admin" },
): Promise<SendCouponEmailResult> {
  const now = opts.now ?? new Date();
  const coupon = await loadCouponWithUsage(id);
  if (!coupon) return { ok: false, status: 404, error: "Coupon not found." };
  if (!coupon.customer_email || !coupon.coupon_purpose) {
    return { ok: false, status: 400, error: "Not a customer coupon." };
  }

  const eligibility = getCouponEmailEligibility(coupon, type, now);
  if (!eligibility.allowed) {
    return { ok: false, status: 409, error: eligibility.reason ?? "This coupon can't be emailed.", eligibility };
  }

  // 2. Claim the send lock (conditional update — only one caller can win).
  const lockUntil = new Date(now.getTime() + SEND_LOCK_MS).toISOString();
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("coupon_campaigns")
    .update({ email_send_lock_until: lockUntil })
    .eq("id", id)
    .or(`email_send_lock_until.is.null,email_send_lock_until.lt.${now.toISOString()}`)
    .select("id");
  if (claimErr) return { ok: false, status: 500, error: claimErr.message };
  if (!claimed || claimed.length === 0) {
    return { ok: false, status: 409, error: "An email for this coupon is already being sent. Wait a moment and refresh." };
  }

  const releaseLock = () =>
    supabaseAdmin.from("coupon_campaigns").update({ email_send_lock_until: null }).eq("id", id);

  // 3. Send — content built from the persisted row only.
  const discountLabel = couponDiscountLabel(coupon);
  const expiresAt = coupon.ends_at ? new Date(coupon.ends_at) : null;
  try {
    if (type === "initial") {
      await sendCustomerCouponEmail({
        customerEmail: coupon.customer_email,
        couponCode: coupon.code,
        purpose: coupon.coupon_purpose,
        discountLabel,
        expiresAt,
        minimumOrderUsd: coupon.minimum_order_amount,
      });
    } else {
      await sendCustomerCouponReminderEmail({
        customerEmail: coupon.customer_email,
        couponCode: coupon.code,
        discountLabel,
        expiresAt,
        reminderNumber: type === "expiring_soon" ? 2 : 1,
      });
    }
  } catch (err) {
    await releaseLock();
    console.error("[coupon-lifecycle] send failed:", err);
    return { ok: false, status: 502, error: "Failed to send email." };
  }

  // 4. Delivery tracking. Deliberately an explicit allow-list of email columns.
  const sentAt = now.toISOString();
  const tracking: Record<string, unknown> = {
    last_email_sent_at: sentAt,
    last_email_type: type,
    email_send_lock_until: null,
  };
  if (type === "initial") {
    // Keep the FIRST send date: the reminder schedule is keyed off it.
    if (!coupon.email_sent_at || new Date(coupon.email_sent_at) > now) tracking.email_sent_at = sentAt;
  } else if (type === "reminder") {
    tracking.reminder_email_count = (coupon.reminder_email_count ?? 0) + 1;
    if (!coupon.reminder1_sent_at) tracking.reminder1_sent_at = sentAt;
  } else {
    tracking.expiring_soon_email_count = (coupon.expiring_soon_email_count ?? 0) + 1;
    if (!coupon.reminder2_sent_at) tracking.reminder2_sent_at = sentAt;
  }

  const { error: trackErr } = await supabaseAdmin.from("coupon_campaigns").update(tracking).eq("id", id);
  if (trackErr) {
    // The email went out; don't report failure (a retry would double-send).
    console.error("[coupon-lifecycle] email sent but tracking update failed:", trackErr);
    await releaseLock();
  }

  await logAudit({
    actorUserId: opts.actor,
    action: "coupon.email_sent",
    entityType: COUPON_AUDIT_ENTITY,
    entityId: id,
    newValue: { type, sent_at: sentAt },
    metadata: {
      code: coupon.code,
      to: coupon.customer_email,
      source: opts.source ?? "admin",
      ends_at_shown: coupon.ends_at,
      effective_status: getCouponEffectiveStatus(coupon, now),
    },
  });

  return { ok: true, sentAt, coupon: { ...coupon, ...(tracking as Partial<CouponRow>) } };
}

// ── Intentional expiration changes ─────────────────────────────────────────────

/**
 * Set or remove a coupon's expiration. The ONLY code path that changes ends_at
 * after creation. Touches ends_at alone — never active, discount, limits,
 * customer, or redemptions — and records previous/new value + actor.
 */
export async function setCouponExpiration(
  id: string,
  endsAt: string | null,
  opts: { actor: string; reason?: string },
): Promise<{ ok: true; coupon: CouponRow } | { ok: false; status: number; error: string }> {
  if (endsAt !== null && Number.isNaN(new Date(endsAt).getTime())) {
    return { ok: false, status: 400, error: "Invalid expiration date." };
  }
  const before = await loadCouponWithUsage(id);
  if (!before) return { ok: false, status: 404, error: "Coupon not found." };

  const normalized = endsAt === null ? null : new Date(endsAt).toISOString();
  if (normalized === (before.ends_at ? new Date(before.ends_at).toISOString() : null)) {
    return { ok: true, coupon: before };
  }

  const { error } = await supabaseAdmin.from("coupon_campaigns").update({ ends_at: normalized }).eq("id", id);
  if (error) return { ok: false, status: 500, error: error.message };

  const now = new Date();
  await logAudit({
    actorUserId: opts.actor,
    action: normalized === null ? "coupon.expiration_removed" : "coupon.expiration_changed",
    entityType: COUPON_AUDIT_ENTITY,
    entityId: id,
    previousValue: { ends_at: before.ends_at },
    newValue: { ends_at: normalized },
    metadata: {
      code: before.code,
      reason: opts.reason ?? null,
      status_before: getCouponEffectiveStatus(before, now),
      status_after: getCouponEffectiveStatus({ ...before, ends_at: normalized }, now),
    },
  });

  return { ok: true, coupon: { ...before, ends_at: normalized } };
}

/** Email + expiration history for one coupon, newest first. */
export async function getCouponHistory(id: string) {
  const { data } = await supabaseAdmin
    .from("audit_logs")
    .select("action, actor_user_id, previous_value, new_value, metadata, created_at")
    .eq("entity_type", COUPON_AUDIT_ENTITY)
    .eq("entity_id", id)
    .order("created_at", { ascending: false })
    .limit(100);
  return (data ?? []) as {
    action: string;
    actor_user_id: string;
    previous_value: { ends_at?: string | null } | null;
    new_value: { ends_at?: string | null; type?: CouponEmailType; sent_at?: string } | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }[];
}
