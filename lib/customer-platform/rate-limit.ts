/**
 * Server-side auth rate limits — SERVER-ONLY.
 *
 * Backed by customer_auth_rate_events + customer_auth_rate_check() (one
 * serialized check-and-record per key), so limits hold across serverless
 * instances — unlike the in-memory limiter in /api/rewards/request-link.
 * Identifiers are stored only as an HMAC, never as raw email / IP.
 *
 * These sit IN FRONT of Supabase Auth's own limits (email send rate, OTP
 * verification attempts), which still apply.
 */

import { createHmac } from "crypto";
import { supabaseAdmin } from "../supabase-admin";

export type RateRule = { bucket: string; windowSeconds: number; max: number };

export const OTP_SEND_RULES = {
  perEmailBurst: { bucket: "otp_send_email_60s", windowSeconds: 60, max: 1 },
  perEmailHour: { bucket: "otp_send_email_1h", windowSeconds: 3600, max: 5 },
  perIpHour: { bucket: "otp_send_ip_1h", windowSeconds: 3600, max: 20 },
} satisfies Record<string, RateRule>;

export const OTP_VERIFY_RULES = {
  perEmail: { bucket: "otp_verify_email_15m", windowSeconds: 900, max: 10 },
  perIp: { bucket: "otp_verify_ip_1h", windowSeconds: 3600, max: 60 },
} satisfies Record<string, RateRule>;

/** The resend cooldown the UI shows; enforced by perEmailBurst above. */
export const OTP_RESEND_COOLDOWN_SECONDS = OTP_SEND_RULES.perEmailBurst.windowSeconds;

function hashSecret(): string {
  const s = process.env.CUSTOMER_AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!s) throw new Error("CUSTOMER_AUTH_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be set");
  return s;
}

export function hashIdentifier(kind: string, value: string): string {
  return createHmac("sha256", hashSecret()).update(`${kind}:${value}`).digest("hex");
}

/**
 * Check-and-record. Returns false when over the limit. If the limiter
 * itself errors we fail CLOSED for sends (avoid email bombing) but the
 * caller decides; see allowOrFail().
 */
export async function consumeRate(rule: RateRule, keyHash: string): Promise<boolean | "error"> {
  const { data, error } = await supabaseAdmin.rpc("customer_auth_rate_check", {
    p_bucket: rule.bucket,
    p_key_hash: keyHash,
    p_window_seconds: rule.windowSeconds,
    p_max: rule.max,
  });
  if (error) {
    console.error("[customer-auth] rate limiter unavailable", { bucket: rule.bucket, code: error.code });
    return "error";
  }
  return data === true;
}

/** First client IP from the proxy chain (Vercel sets x-forwarded-for). */
export function clientIp(headers: Headers): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip") || "unknown";
}
