import { NextRequest, NextResponse } from "next/server";
import { LEGACY_STAFF_COOKIES, STAFF_SESSION_COOKIE, revokeStaffSessionByToken, staffCookieOptions } from "@/lib/staff-session";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  await revokeStaffSessionByToken(req.cookies.get(STAFF_SESSION_COOKIE)?.value, "logout");
  const res = NextResponse.json({ ok: true });
  res.cookies.set(STAFF_SESSION_COOKIE, "", staffCookieOptions(0));
  for (const legacy of LEGACY_STAFF_COOKIES) res.cookies.set(legacy, "", { maxAge: 0, path: "/" });
  return res;
}
