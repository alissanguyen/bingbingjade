import { NextRequest, NextResponse } from "next/server";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { parseEmail, parseOtp, safeNextPath } from "@/lib/customer-platform/validation";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { OTP_VERIFY_RULES, clientIp, consumeRate, hashIdentifier } from "@/lib/customer-platform/rate-limit";
import { verifyEmailOtp } from "@/lib/customer-platform/otp";
import { linkCustomerAccount } from "@/lib/customer-platform/link";
import { createCustomerSession } from "@/lib/customer-platform/session";
import { recordServerEngagementEvent } from "@/lib/engagement/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const NEEDS_SUPPORT =
  "We couldn't open your account automatically. Please contact us and we'll sort it out for you personally.";

export async function POST(req: NextRequest) {
  if (!customerAccountsEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Invalid request." }, { status: 403, headers: NO_STORE });

  const body = (await req.json().catch(() => null)) as { email?: unknown; code?: unknown; next?: unknown } | null;
  const email = parseEmail(body?.email);
  const code = parseOtp(body?.code);
  if (!email) return NextResponse.json({ error: "Please enter a valid email address." }, { status: 400, headers: NO_STORE });
  if (!code) return NextResponse.json({ error: "Please enter the 6-digit code from your email." }, { status: 400, headers: NO_STORE });

  for (const [rule, key] of [
    [OTP_VERIFY_RULES.perIp, hashIdentifier("ip", clientIp(req.headers))],
    [OTP_VERIFY_RULES.perEmail, hashIdentifier("email", email)],
  ] as const) {
    const allowed = await consumeRate(rule, key);
    if (allowed === "error") {
      return NextResponse.json({ error: "Sign-in is temporarily unavailable. Please try again shortly." }, { status: 503, headers: NO_STORE });
    }
    if (!allowed) {
      return NextResponse.json(
        { error: "Too many attempts. Please wait a few minutes and request a new code." },
        { status: 429, headers: { ...NO_STORE, "Retry-After": String(rule.windowSeconds) } },
      );
    }
  }

  const verified = await verifyEmailOtp(email, code);
  if (!verified.ok) {
    const map = {
      invalid: { status: 400, error: "That code isn't right. Please check it and try again." },
      expired: { status: 400, error: "That code has expired. Please request a new one." },
      rate_limited: { status: 429, error: "Too many attempts. Please wait a few minutes and request a new code." },
      unavailable: { status: 503, error: "Sign-in is temporarily unavailable. Please try again shortly." },
    } as const;
    const m = map[verified.reason];
    return NextResponse.json({ error: m.error, reason: verified.reason }, { status: m.status, headers: NO_STORE });
  }

  // Identity resolution happens only now, after proof of email ownership.
  const link = await linkCustomerAccount(verified.authUserId, verified.email);
  if (link.status !== "ok") {
    if (link.status === "error") {
      return NextResponse.json({ error: "Something went wrong opening your account. Please try again." }, { status: 500, headers: NO_STORE });
    }
    return NextResponse.json({ error: NEEDS_SUPPORT, reason: "needs_support" }, { status: 403, headers: NO_STORE });
  }

  await createCustomerSession({
    customerId: link.customerId,
    authUserId: verified.authUserId,
    userAgent: req.headers.get("user-agent"),
  });

  if (link.activated) {
    await recordServerEngagementEvent({
      eventType: "account_activated",
      customerId: link.customerId,
      dedupKey: `account_activated:${link.customerId}`,
    });
  }

  return NextResponse.json(
    {
      ok: true,
      redirectTo: safeNextPath(body?.next),
      firstVisit: link.activated,
    },
    { headers: NO_STORE },
  );
}
