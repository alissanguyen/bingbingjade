import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { hashPassword, passwordNeedsRehash, verifyPassword } from "@/lib/approved-auth";
import {
  LEGACY_STAFF_COOKIES,
  STAFF_SESSION_COOKIE,
  createStaffSession,
  revokeStaffSessionByToken,
  staffCookieOptions,
} from "@/lib/staff-session";
import { staffLoginAllowed, STAFF_LOGIN_RATE_LIMITED_MESSAGE } from "@/lib/staff-login-guard";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { logAudit } from "@/lib/audit";

// A fixed, valid hash so unknown emails cost the same PBKDF2 work as real ones
// (no account-existence timing signal). Never matches any input in practice.
const DUMMY_HASH = hashPassword("dummy-password-for-constant-time");

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  let body: { email?: string; password?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!email || !password) {
    return NextResponse.json({ error: "Email and password are required." }, { status: 400 });
  }

  if (!(await staffLoginAllowed(req.headers, email))) {
    return NextResponse.json({ error: STAFF_LOGIN_RATE_LIMITED_MESSAGE }, { status: 429 });
  }

  const { data: user } = await supabaseAdmin
    .from("approved_users")
    .select("id, email, full_name, access_level, role, password_hash, is_active, session_version")
    .eq("email", email)
    .maybeSingle();

  const passwordOk = verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !user.is_active || !passwordOk) {
    return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
  }

  // Transparent upgrade of legacy 100k-iteration hashes. Does not touch
  // session_version (this is not a password change).
  if (passwordNeedsRehash(user.password_hash)) {
    await supabaseAdmin
      .from("approved_users")
      .update({ password_hash: hashPassword(password) })
      .eq("id", user.id)
      .eq("password_hash", user.password_hash);
  }

  // Session fixation: revoke whatever session the browser presented, issue a new token.
  await revokeStaffSessionByToken(req.cookies.get(STAFF_SESSION_COOKIE)?.value, "replaced_by_login");
  const { token, sessionId } = await createStaffSession({
    kind: "approved",
    approvedUserId: user.id,
    credentialVersion: String(user.session_version),
    userAgent: req.headers.get("user-agent"),
  });
  await logAudit({
    actorUserId: `approved:${user.id}`,
    action: "staff.login",
    entityType: "staff_session",
    entityId: sessionId,
  }).catch(() => undefined);

  const res = NextResponse.json({
    ok: true,
    user: { id: user.id, email: user.email, full_name: user.full_name, access_level: user.access_level, role: user.role },
  });
  res.headers.set("Cache-Control", "no-store");
  res.cookies.set(STAFF_SESSION_COOKIE, token, staffCookieOptions());
  for (const legacy of LEGACY_STAFF_COOKIES) res.cookies.set(legacy, "", { maxAge: 0, path: "/" });
  return res;
}
