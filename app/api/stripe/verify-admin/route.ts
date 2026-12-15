import { NextRequest, NextResponse } from "next/server";
import { adminPasswordMatches } from "@/lib/staff-session";
import { staffLoginAllowed, STAFF_LOGIN_RATE_LIMITED_MESSAGE } from "@/lib/staff-login-guard";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";

/**
 * Beta-checkout admin unlock. Only meaningful when NEXT_PUBLIC_CHECKOUT_MODE
 * is not "live"; in live mode it does not exist (it used to be an unthrottled
 * ADMIN_PASSWORD oracle in every mode). Rate limited like the admin login.
 */
export async function POST(req: NextRequest) {
  if (process.env.NEXT_PUBLIC_CHECKOUT_MODE === "live") {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden." }, { status: 403 });

  let password: unknown;
  try {
    ({ password } = await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!(await staffLoginAllowed(req.headers, "admin"))) {
    return NextResponse.json({ error: STAFF_LOGIN_RATE_LIMITED_MESSAGE }, { status: 429 });
  }
  if (adminPasswordMatches(password)) {
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "Invalid password." }, { status: 401 });
}
