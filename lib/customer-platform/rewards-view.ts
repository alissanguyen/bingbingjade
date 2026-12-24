/**
 * Read-only status derivations for the customer's rewards & offers page —
 * pure, unit-tested. These NEVER write: viewing a coupon or credit cannot
 * change its expiry, status or redemptions.
 */

import { getCouponEffectiveStatus, type CouponEffectiveStatus, type CouponStatusInput } from "../coupon-status";

export type WalletStatus = "active" | "scheduled" | "expired" | "redeemed" | "revoked" | "inactive" | "not_eligible";

export const WALLET_STATUS_LABEL: Record<WalletStatus, string> = {
  active: "Active",
  scheduled: "Upcoming",
  expired: "Expired",
  redeemed: "Redeemed",
  revoked: "Revoked",
  inactive: "Inactive",
  not_eligible: "Not eligible",
};

/** Personal coupon — delegates to the shop's single source of truth. */
export function couponWalletStatus(c: CouponStatusInput, now: Date = new Date()): WalletStatus {
  const s: CouponEffectiveStatus = getCouponEffectiveStatus(c, now);
  return s;
}

/**
 * Code-based store credit. The stored status may lag the clock (an 'active'
 * row whose expires_at has passed is EXPIRED here), mirroring how coupon
 * status is computed rather than trusted.
 */
export function storeCreditWalletStatus(
  sc: { status: string; remaining_amount_cents: number; starts_at: string | null; expires_at: string | null },
  now: Date = new Date(),
): WalletStatus {
  if (sc.status === "revoked") return "revoked";
  if (sc.status === "fully_used" || sc.remaining_amount_cents <= 0) return "redeemed";
  if (sc.status === "expired") return "expired";
  if (sc.expires_at && new Date(sc.expires_at).getTime() < now.getTime()) return "expired";
  if (sc.starts_at && new Date(sc.starts_at).getTime() > now.getTime()) return "scheduled";
  return "active";
}

/**
 * Subscriber welcome coupon (email_subscribers). Mirrors the checks in
 * lib/discount.ts validateWelcomeCouponCode: redeemed → expired → first
 * order only.
 */
export function welcomeCouponWalletStatus(
  w: { welcome_discount_redeemed_at: string | null; welcome_coupon_expires_at: string | null },
  paidOrderCount: number,
  now: Date = new Date(),
): WalletStatus {
  if (w.welcome_discount_redeemed_at) return "redeemed";
  if (w.welcome_coupon_expires_at && new Date(w.welcome_coupon_expires_at).getTime() < now.getTime()) return "expired";
  if (paidOrderCount > 0) return "not_eligible";
  return "active";
}

/** Remaining uses for this customer, when the coupon is capped. */
export function couponRemainingUses(c: { max_redemptions_per_customer: number | null; max_total_redemptions: number | null }, usedByCustomer: number, usedTotal: number): number | null {
  const caps: number[] = [];
  if (c.max_redemptions_per_customer != null) caps.push(c.max_redemptions_per_customer - usedByCustomer);
  if (c.max_total_redemptions != null) caps.push(c.max_total_redemptions - usedTotal);
  if (caps.length === 0) return null;
  return Math.max(0, Math.min(...caps));
}
