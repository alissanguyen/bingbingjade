/**
 * Email OTP via Supabase Auth — SERVER-ONLY.
 *
 * The provider generates, emails, expires and single-use-verifies the
 * six-digit code; nothing here generates or compares codes. We call it from
 * the server (never from the browser) with a throwaway, non-persisting
 * anon-key client, so no Supabase session is ever stored in the browser.
 *
 * Required dashboard configuration (see docs/customer-platform-architecture.md
 * → "Configuration"): Email provider enabled, OTP length 6, OTP expiry
 * (≤ 600 s recommended), custom SMTP (Resend) and the "Magic Link" and
 * "Confirm signup" templates showing {{ .Token }} rather than a link.
 */

import { createClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "../supabase-admin";

function authClient() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export type OtpSendResult = { ok: true } | { ok: false; reason: "rate_limited" | "delivery_failed" };

/**
 * Ask the provider to email a code. shouldCreateUser: true gives one unified
 * sign-in / sign-up flow; an auth user is only ever created for someone who
 * asked for a code themselves (never pre-created for historical customers).
 */
export async function sendEmailOtp(email: string): Promise<OtpSendResult> {
  const { error } = await authClient().auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true },
  });
  if (!error) return { ok: true };
  const code = (error as { code?: string }).code;
  if (code === "over_email_send_rate_limit" || code === "over_request_rate_limit" || error.status === 429) {
    return { ok: false, reason: "rate_limited" };
  }
  // Never log the email or the provider message verbatim (may echo the address).
  console.error("[customer-auth] OTP send failed", { code: code ?? null, status: error.status ?? null });
  return { ok: false, reason: "delivery_failed" };
}

export type OtpVerifyResult =
  | { ok: true; authUserId: string; email: string }
  | { ok: false; reason: "invalid" | "expired" | "rate_limited" | "unavailable" };

export async function verifyEmailOtp(email: string, token: string): Promise<OtpVerifyResult> {
  const { data, error } = await authClient().auth.verifyOtp({ email, token, type: "email" });

  if (error || !data?.user) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "otp_expired") return { ok: false, reason: "expired" };
    if (code === "over_request_rate_limit" || error?.status === 429) return { ok: false, reason: "rate_limited" };
    if (error?.status && error.status >= 500) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "invalid" };
  }

  // We only needed proof of email ownership. Revoke the provider session so
  // no Supabase refresh token stays alive anywhere.
  if (data.session?.access_token) {
    await supabaseAdmin.auth.admin.signOut(data.session.access_token, "global").catch(() => undefined);
  }

  const verifiedEmail = (data.user.email ?? "").trim().toLowerCase();
  if (!verifiedEmail || verifiedEmail !== email) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, authUserId: data.user.id, email: verifiedEmail };
}
