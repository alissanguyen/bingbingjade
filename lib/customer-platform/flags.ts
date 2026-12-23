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

// ── Phase 2 (customer experience & engagement) ──────────────────────────────
//
// ONE variable, a comma-separated list, so rollout is "append a word and
// redeploy" instead of ten env vars:
//
//   CUSTOMER_PHASE2_FEATURES=saved_pieces,jade_preferences,birthday,notifications
//
// Nothing is on unless listed. Account-backed features additionally need
// CUSTOMER_ACCOUNTS_ENABLED (phase2AccountFeature). Social proof, popular,
// trending and affinity also stay invisible until the aggregates contain
// genuine data above the thresholds in lib/engagement/config.ts.

export const PHASE2_FEATURES = [
  "saved_pieces",     // heart buttons, guest list, /saved, /account/saved
  "jade_preferences", // /account/preferences
  "birthday",         // /account/birthday
  "notifications",    // /account/notifications (consent only — nothing is sent)
  "recently_viewed",  // local + account history, Recently Viewed rows
  "social_proof",     // product-page cart / views / saves indicators
  "popular",          // Popular Pieces + "Most Popular" sort
  "trending",         // Trending Now + Trending badge
  "personalized",     // Curated for You, More in Your Size
  "affinity",         // Shoppers Also Viewed
  "birthday_rewards", // Phase 2.1: automatic birthday coupons (needs "birthday" too)
] as const;
export type Phase2Feature = (typeof PHASE2_FEATURES)[number];

export function phase2Features(): Set<Phase2Feature> {
  const raw = process.env.CUSTOMER_PHASE2_FEATURES ?? "";
  const out = new Set<Phase2Feature>();
  for (const part of raw.split(",")) {
    const v = part.trim().toLowerCase();
    if ((PHASE2_FEATURES as readonly string[]).includes(v)) out.add(v as Phase2Feature);
  }
  return out;
}

export function phase2Enabled(feature: Phase2Feature): boolean {
  return phase2Features().has(feature);
}

/** A Phase 2 feature that stores data against the customer account. */
export function phase2AccountFeature(feature: Phase2Feature): boolean {
  return customerAccountsEnabled() && phase2Enabled(feature);
}
