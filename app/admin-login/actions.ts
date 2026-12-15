"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  LEGACY_STAFF_COOKIES,
  STAFF_SESSION_COOKIE,
  adminCredentialVersion,
  adminPasswordMatches,
  createStaffSession,
  revokeStaffSessionByToken,
  staffCookieOptions,
  verifyStaffToken,
} from "@/lib/staff-session";
import { staffLoginAllowed, STAFF_LOGIN_RATE_LIMITED_MESSAGE } from "@/lib/staff-login-guard";
import { logAudit } from "@/lib/audit";

/** Only same-site relative paths; never an absolute or protocol-relative URL. */
function safeRedirect(target: string): string {
  return typeof target === "string" && target.startsWith("/") && !target.startsWith("//") && !target.startsWith("/\\") ? target : "/add";
}

export async function adminLogin(
  redirectTo: string,
  formData: FormData
): Promise<{ error: string }> {
  const password = formData.get("password");
  const hdrs = await headers();

  // Server actions already enforce same-origin (Next.js Origin check).
  if (!(await staffLoginAllowed(hdrs, "admin"))) {
    return { error: STAFF_LOGIN_RATE_LIMITED_MESSAGE };
  }
  const credential = adminCredentialVersion();
  if (!credential || !adminPasswordMatches(password)) {
    return { error: "Incorrect password." };
  }

  const cookieStore = await cookies();
  // Session fixation: any session presented before login is revoked; the new
  // one always gets a freshly generated token.
  await revokeStaffSessionByToken(cookieStore.get(STAFF_SESSION_COOKIE)?.value, "replaced_by_login");
  const { token, sessionId } = await createStaffSession({
    kind: "admin",
    credentialVersion: credential,
    userAgent: hdrs.get("user-agent"),
  });
  cookieStore.set(STAFF_SESSION_COOKIE, token, staffCookieOptions());
  for (const legacy of LEGACY_STAFF_COOKIES) cookieStore.delete(legacy);
  await logAudit({ actorUserId: "admin", action: "staff.login", entityType: "staff_session", entityId: sessionId }).catch(() => undefined);

  redirect(safeRedirect(redirectTo));
}

export async function revalidateAll() {
  revalidatePath("/");
  revalidatePath("/products");
  revalidatePath("/products/[slug]", "page");
}

export async function adminLogout() {
  const cookieStore = await cookies();
  const token = cookieStore.get(STAFF_SESSION_COOKIE)?.value;
  const principal = await verifyStaffToken(token);
  await revokeStaffSessionByToken(token, "logout");
  cookieStore.delete(STAFF_SESSION_COOKIE);
  for (const legacy of LEGACY_STAFF_COOKIES) cookieStore.delete(legacy);
  redirect(principal?.type === "approved" ? "/approved-login" : "/admin-login");
}
