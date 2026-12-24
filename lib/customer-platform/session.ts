/**
 * Customer sessions — SERVER-ONLY.
 *
 * Supabase Auth is used for exactly one thing: proving the customer controls
 * an email address (OTP issued, delivered, expired and verified by the
 * provider). The Supabase session it returns is revoked immediately; the
 * customer's session on this site is our own opaque token:
 *
 *   cookie  __Host-bbj_customer_session (bbj_customer_session in dev) =
 *           32 random bytes (base64url), httpOnly, Secure in production,
 *           SameSite=Lax, Path=/, no Domain, 30-day absolute lifetime
 *   db      customer_sessions.token_hash = sha256(token); the token itself is
 *           never stored or logged
 *
 * Why not Supabase's JWT session: the shop has no @supabase/ssr / cookie
 * session plumbing, admin auth is a separate cookie system, and an opaque
 * server-side session gives instant revocation (sign-out everywhere,
 * account closure) without handing the browser a token that could be used
 * directly against the Supabase REST API.
 *
 * Completely separate from admin_session / approved_session: nothing here
 * reads those cookies, and getSessionUser() (lib/approved-auth.ts) never
 * reads this one, so a customer login can never confer staff privileges.
 *
 * A non-httpOnly hint cookie (bbj_signed_in=1) lets the storefront navbar
 * show "Account" vs "Sign in" with zero server work. It is a display hint
 * only and is never used for authorization.
 */

import { createHash, randomBytes } from "crypto";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { supabaseAdmin } from "../supabase-admin";
import { customerAccountsEnabled } from "./flags";
import { isSharedDataTestDeployment } from "../test-environment";
import { isTestCustomer } from "./test-accounts";
import { CUSTOMER_AVATAR_COOKIE } from "./avatar";
import { getCustomerIdentity } from "./identity-server";

const SECURE_COOKIES = process.env.NODE_ENV === "production";
// __Host- (production): the browser only accepts it Secure, host-only, Path=/,
// so no subdomain or plain-http page can set or overwrite the session cookie.
export const CUSTOMER_SESSION_COOKIE = SECURE_COOKIES ? "__Host-bbj_customer_session" : "bbj_customer_session";
export const CUSTOMER_HINT_COOKIE = "bbj_signed_in";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_SEEN_THROTTLE_MS = 60 * 60 * 1000;

export type CustomerAccount = {
  id: string;
  email: string;
  customer_name: string;
  first_name: string | null;
  last_name: string | null;
  profile_phone: string | null;
  account_activated_at: string | null;
  last_login_at: string | null;
  profile_updated_at: string | null;
  created_at: string;
};

export type CustomerSession = {
  sessionId: string;
  authUserId: string;
  createdAt: string;
  customer: CustomerAccount;
};

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: SECURE_COOKIES,
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

/**
 * Start a fresh session after a successful OTP verification. Any session
 * token the browser already presented is revoked first (no session
 * fixation: a pre-set cookie can never become an authenticated one).
 */
export async function createCustomerSession(params: {
  customerId: string;
  authUserId: string;
  userAgent: string | null;
}): Promise<void> {
  const jar = await cookies();
  const previous = jar.get(CUSTOMER_SESSION_COOKIE)?.value;
  if (previous) {
    await supabaseAdmin
      .from("customer_sessions")
      .update({ revoked_at: new Date().toISOString(), revoke_reason: "replaced_by_login" })
      .eq("token_hash", hashSessionToken(previous))
      .is("revoked_at", null);
  }

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const { error } = await supabaseAdmin.from("customer_sessions").insert({
    customer_id: params.customerId,
    auth_user_id: params.authUserId,
    token_hash: hashSessionToken(token),
    expires_at: expiresAt.toISOString(),
    user_agent_summary: summarizeUserAgent(params.userAgent),
  });
  if (error) throw new Error(`createCustomerSession failed: ${error.message}`);

  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  jar.set(CUSTOMER_SESSION_COOKIE, token, cookieOptions(maxAge));
  jar.set(CUSTOMER_HINT_COOKIE, "1", { ...cookieOptions(maxAge), httpOnly: false });
  setCustomerAvatarCookie(jar, (await getCustomerIdentity(params.customerId)).avatarKey, maxAge);
}

type CookieJar = Awaited<ReturnType<typeof cookies>>;

/** Display-only: which avatar the navbar draws (an avatar key; never authorization). */
export function setCustomerAvatarCookie(jar: CookieJar, key: string, maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)): string {
  jar.set(CUSTOMER_AVATAR_COOKIE, key, { ...cookieOptions(maxAgeSeconds), httpOnly: false });
  return key;
}

/** "Safari on iPhone"-level summary — never the raw header. */
export function summarizeUserAgent(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "device";
  return `${browser} on ${os}`;
}

const CUSTOMER_ACCOUNT_SELECT =
  "id, customer_email, customer_name, first_name, last_name, profile_phone, account_activated_at, last_login_at, profile_updated_at, created_at, auth_user_id, account_status";

/**
 * The signed-in customer for this request, or null. Memoised per request.
 * A session is valid only while: not revoked, not expired, the customer's
 * account_status is 'active', and the customer record is still linked to
 * the same auth account the session was created for (an admin closing or
 * unlinking an account therefore ends its sessions immediately).
 */
export const getCustomerSession = cache(async (): Promise<CustomerSession | null> => {
  if (!customerAccountsEnabled()) return null;
  const jar = await cookies();
  const token = jar.get(CUSTOMER_SESSION_COOKIE)?.value;
  if (!token || token.length < 20 || token.length > 100) return null;

  const { data: session } = await supabaseAdmin
    .from("customer_sessions")
    .select("id, customer_id, auth_user_id, created_at, last_seen_at, expires_at, revoked_at")
    .eq("token_hash", hashSessionToken(token))
    .maybeSingle();

  if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) return null;

  const { data: customer } = await supabaseAdmin
    .from("customers")
    .select(CUSTOMER_ACCOUNT_SELECT)
    .eq("id", session.customer_id)
    .maybeSingle();

  if (!customer || customer.account_status !== "active" || customer.auth_user_id !== session.auth_user_id) return null;

  // Restricted test deployment (shared production data): only a designated
  // test account is ever signed in, even with an otherwise valid session.
  if (isSharedDataTestDeployment() && (await isTestCustomer(customer.id)) !== true) return null;

  if (Date.now() - new Date(session.last_seen_at).getTime() > LAST_SEEN_THROTTLE_MS) {
    // Best effort; never blocks the request.
    void supabaseAdmin.from("customer_sessions").update({ last_seen_at: new Date().toISOString() }).eq("id", session.id).then(() => undefined, () => undefined);
  }

  return {
    sessionId: session.id,
    authUserId: session.auth_user_id,
    createdAt: session.created_at,
    customer: {
      id: customer.id,
      email: customer.customer_email,
      customer_name: customer.customer_name,
      first_name: customer.first_name,
      last_name: customer.last_name,
      profile_phone: customer.profile_phone,
      account_activated_at: customer.account_activated_at,
      last_login_at: customer.last_login_at,
      profile_updated_at: customer.profile_updated_at,
      created_at: customer.created_at,
    },
  };
});

/** For /account pages: the session or a redirect to /login?next=…  */
export async function requireCustomer(nextPath: string): Promise<CustomerSession> {
  if (!customerAccountsEnabled()) redirect("/");
  const session = await getCustomerSession();
  if (!session) redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  return session;
}

/** Revoke the current browser's session and clear both cookies. */
export async function endCurrentCustomerSession(reason = "sign_out"): Promise<void> {
  const jar = await cookies();
  const token = jar.get(CUSTOMER_SESSION_COOKIE)?.value;
  if (token) {
    await supabaseAdmin
      .from("customer_sessions")
      .update({ revoked_at: new Date().toISOString(), revoke_reason: reason })
      .eq("token_hash", hashSessionToken(token))
      .is("revoked_at", null);
  }
  jar.set(CUSTOMER_SESSION_COOKIE, "", cookieOptions(0));
  jar.set(CUSTOMER_HINT_COOKIE, "", { ...cookieOptions(0), httpOnly: false });
  jar.set(CUSTOMER_AVATAR_COOKIE, "", { ...cookieOptions(0), httpOnly: false });
}

/**
 * Expire the display-only hint cookies (bbj_signed_in, bbj_avatar). For when
 * they outlive the real session (expired, revoked, or set by another app on
 * the same host), so the navbar stops drawing a signed-in avatar.
 */
export function clearCustomerHintCookies(jar: Awaited<ReturnType<typeof cookies>>): void {
  jar.set(CUSTOMER_HINT_COOKIE, "", { ...cookieOptions(0), httpOnly: false });
  jar.set(CUSTOMER_AVATAR_COOKIE, "", { ...cookieOptions(0), httpOnly: false });
}

/** Revoke every session of a customer (sign out everywhere / admin action). */
export async function revokeAllCustomerSessions(customerId: string, reason: string): Promise<number> {
  const { data } = await supabaseAdmin
    .from("customer_sessions")
    .update({ revoked_at: new Date().toISOString(), revoke_reason: reason })
    .eq("customer_id", customerId)
    .is("revoked_at", null)
    .select("id");
  return data?.length ?? 0;
}

/** Display name for greetings: first name, else profile name, else nothing. */
export function customerGreetingName(c: Pick<CustomerAccount, "first_name" | "customer_name">): string | null {
  const first = c.first_name?.trim();
  if (first) return first;
  const name = c.customer_name?.trim();
  if (name) return name.split(/\s+/)[0];
  return null;
}
