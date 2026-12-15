/**
 * Customer platform feature flags (Phase 1).
 *
 * Plain environment variables — the codebase has no flag service, and these
 * are read per call so tests and a redeploy can flip them. Every flag that
 * gates something customer-facing defaults OFF; turning any of them off never
 * affects guest checkout, which does not depend on any of this code.
 *
 *   CUSTOMER_ACCOUNTS_ENABLED            /login, /account/*, navbar account link,
 *                                        post-purchase invite, checkout prefill
 *   CUSTOMER_HISTORICAL_LINKING_ENABLED  after OTP, attach the email's
 *                                        un-owned historical orders / store
 *                                        credits (default ON when accounts are on)
 *   CUSTOMER_INVITATIONS_ENABLED         admin can actually SEND activation
 *                                        invitations (preview always works)
 *   ENGAGEMENT_TRACKING_ENABLED          first-party engagement events
 */

function readFlag(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return defaultValue;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function customerAccountsEnabled(): boolean {
  return readFlag("CUSTOMER_ACCOUNTS_ENABLED", false);
}

export function historicalLinkingEnabled(): boolean {
  return readFlag("CUSTOMER_HISTORICAL_LINKING_ENABLED", true);
}

export function customerInvitationsEnabled(): boolean {
  return readFlag("CUSTOMER_INVITATIONS_ENABLED", false);
}

export function engagementTrackingEnabled(): boolean {
  return readFlag("ENGAGEMENT_TRACKING_ENABLED", false);
}

/** Raw-event retention in days (min 7, default 90). */
export function engagementRetentionDays(): number {
  const n = Number.parseInt(process.env.ENGAGEMENT_RETENTION_DAYS ?? "", 10);
  return Number.isFinite(n) && n >= 7 ? n : 90;
}
