import { NextRequest, NextResponse } from "next/server";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { parseEmail } from "@/lib/customer-platform/validation";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import {
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_SEND_RULES,
  clientIp,
  consumeRate,
  hashIdentifier,
} from "@/lib/customer-platform/rate-limit";
import { sendEmailOtp } from "@/lib/customer-platform/otp";
import { isSharedDataTestDeployment } from "@/lib/test-environment";
import { isTestAccountEmail } from "@/lib/customer-platform/test-accounts";

export const dynamic = "force-dynamic";

// Identical for new and returning customers — never reveals whether the
// address belongs to an existing customer.
const SENT = {
  ok: true,
  message: "We've sent a 6-digit code to your email. It expires in a few minutes.",
  cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
};

const NO_STORE = { "Cache-Control": "no-store" };

// On a restricted test deployment (Preview, shared production database)
// only designated test accounts may sign in, so no genuine customer is
// emailed, linked or changed from there.
const TEST_ACCOUNTS_ONLY = {
  error: "This is a test deployment. Only designated test accounts can sign in here.",
  reason: "test_accounts_only",
};

export async function POST(req: NextRequest) {
  if (!customerAccountsEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Invalid request." }, { status: 403, headers: NO_STORE });

  const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
  const email = parseEmail(body?.email);
  if (!email) {
    return NextResponse.json({ error: "Please enter a valid email address." }, { status: 400, headers: NO_STORE });
  }

  if (isSharedDataTestDeployment() && !(await isTestAccountEmail(email))) {
    return NextResponse.json(TEST_ACCOUNTS_ONLY, { status: 403, headers: NO_STORE });
  }

  const ipKey = hashIdentifier("ip", clientIp(req.headers));
  const emailKey = hashIdentifier("email", email);

  for (const [rule, key] of [
    [OTP_SEND_RULES.perIpHour, ipKey],
    [OTP_SEND_RULES.perEmailBurst, emailKey],
    [OTP_SEND_RULES.perEmailHour, emailKey],
  ] as const) {
    const allowed = await consumeRate(rule, key);
    if (allowed === "error") {
      // Fail closed: never send unthrottled email.
      return NextResponse.json({ error: "Sign-in is temporarily unavailable. Please try again shortly." }, { status: 503, headers: NO_STORE });
    }
    if (!allowed) {
      return NextResponse.json(
        { error: "Please wait a moment before requesting another code.", retryAfterSeconds: rule.windowSeconds },
        { status: 429, headers: { ...NO_STORE, "Retry-After": String(rule.windowSeconds) } },
      );
    }
  }

  const sent = await sendEmailOtp(email);
  if (!sent.ok) {
    if (sent.reason === "rate_limited") {
      return NextResponse.json(
        { error: "Please wait a moment before requesting another code.", retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS },
        { status: 429, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { error: "We couldn't send a code right now. Please try again in a few minutes, or contact us if this keeps happening." },
      { status: 502, headers: NO_STORE },
    );
  }

  return NextResponse.json(SENT, { headers: NO_STORE });
}
