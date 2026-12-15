/**
 * Staff sessions (admin, partners, catalog contributors) — SERVER-ONLY.
 *
 * Replaces the legacy cookies (2026-12-15 security remediation):
 *   - admin_session    held the raw ADMIN_PASSWORD
 *   - approved_session was an HMAC keyed by ADMIN_PASSWORD
 * Both are no longer accepted anywhere and are cleared on login/logout.
 *
 * The cookie now holds an opaque 32-byte random token. Only its sha256 is
 * stored (public.staff_sessions, migration_150, service-role only). Every
 * request is verified against that row, so a session can be revoked
 * individually, per staff member, or globally, and expires server-side.
 *
 * Credential binding (password-change / restriction invalidation):
 *   - partner / employee: credential_version = approved_users.session_version
 *     at login. Changing the password, suspending, deactivating or "revoke
 *     sessions" bumps session_version → every older session stops working.
 *     is_active is re-checked on every request; the role is read from the DB.
 *   - admin: credential_version = HMAC(server secret, ADMIN_PASSWORD). Changing
 *     ADMIN_PASSWORD in the environment invalidates every admin session. The
 *     password itself (or a fast unkeyed hash of it) is never stored.
 *
 * Customer sessions (bbj_customer_session / customer_sessions) are a separate
 * table and cookie and can never satisfy a staff check.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { supabaseAdmin } from "./supabase-admin";

export const STAFF_SECURE_COOKIES = process.env.NODE_ENV === "production";
export const STAFF_SESSION_COOKIE = STAFF_SECURE_COOKIES ? "__Host-bbj_staff_session" : "bbj_staff_session";
/** Pre-remediation cookies: never trusted, always cleared. */
export const LEGACY_STAFF_COOKIES = ["admin_session", "approved_session"] as const;
/** Both spellings, for callers that only need "is a staff cookie present" (e.g. analytics opt-out). */
export const ALL_STAFF_COOKIE_NAMES = ["__Host-bbj_staff_session", "bbj_staff_session", ...LEGACY_STAFF_COOKIES];

export const STAFF_SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // absolute lifetime (unchanged from before)
export const STAFF_SESSION_IDLE_SECONDS = 48 * 60 * 60; // unused for 48h → expired
const LAST_SEEN_REFRESH_MS = 10 * 60 * 1000;

export type StaffRole = "partner" | "catalog_contributor";

export type StaffUser = {
  id: string;
  email: string;
  full_name: string;
  access_level: "standard" | "senior";
  role: StaffRole;
};

export type StaffPrincipal =
  | { type: "admin"; sessionId: string }
  | { type: "approved"; sessionId: string; user: StaffUser };

// ── Primitives ────────────────────────────────────────────────────────────────

export function hashStaffToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function serverSecret(): string {
  const s = process.env.CUSTOMER_AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!s) throw new Error("CUSTOMER_AUTH_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be set");
  return s;
}

/**
 * Keyed fingerprint of the current ADMIN_PASSWORD. Stored on admin sessions so
 * a password change revokes them. Keyed with a server secret so the DB value
 * cannot be brute-forced offline into the password.
 */
export function adminCredentialVersion(): string | null {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return null;
  return createHmac("sha256", serverSecret()).update(`staff-admin-credential:v1:${pw}`).digest("hex").slice(0, 32);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Constant-time comparison against ADMIN_PASSWORD. False when it is not configured. */
export function adminPasswordMatches(candidate: unknown): boolean {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw || typeof candidate !== "string" || candidate.length === 0) return false;
  // Compare digests so the length of the real password is not leaked by timing.
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(pw).digest();
  return timingSafeEqual(a, b);
}

/** Shape-check before any DB lookup: 43-char base64url. */
export function looksLikeStaffToken(value: string | undefined | null): value is string {
  return !!value && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function staffCookieOptions(maxAgeSeconds = STAFF_SESSION_MAX_AGE_SECONDS) {
  return {
    httpOnly: true,
    secure: STAFF_SECURE_COOKIES,
    // Strict: a staff cookie is never sent on a cross-site request, including
    // top-level navigations, which removes CSRF on every staff route.
    sameSite: "strict" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

// ── Create / verify / revoke ─────────────────────────────────────────────────

export async function createStaffSession(params: {
  kind: "admin" | "approved";
  approvedUserId?: string;
  credentialVersion: string;
  userAgent?: string | null;
}): Promise<{ token: string; sessionId: string }> {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const { data, error } = await supabaseAdmin
    .from("staff_sessions")
    .insert({
      token_hash: hashStaffToken(token),
      staff_type: params.kind,
      approved_user_id: params.kind === "approved" ? params.approvedUserId : null,
      credential_version: params.credentialVersion,
      user_agent: summarizeUserAgent(params.userAgent ?? null),
      expires_at: new Date(now + STAFF_SESSION_MAX_AGE_SECONDS * 1000).toISOString(),
    })
    .select("id")
    .single();
  if (error || !data) {
    console.error("[staff-auth] could not create session", { code: error?.code });
    throw new Error("Could not create staff session.");
  }
  return { token, sessionId: data.id as string };
}

type StaffUserRow = {
  id: string;
  email: string;
  full_name: string;
  access_level: "standard" | "senior";
  role: StaffRole;
  is_active: boolean;
  session_version: number;
};

export type SessionRow = {
  id: string;
  staff_type: "admin" | "approved";
  credential_version: string;
  expires_at: string;
  last_seen_at: string;
  revoked_at: string | null;
  // PostgREST may return the embedded row as an object or a one-element array.
  approved_users: StaffUserRow | StaffUserRow[] | null;
};

/** Pure decision logic, exported for tests. */
export function evaluateStaffSession(
  row: SessionRow | null,
  nowMs: number,
  currentAdminCredential: string | null
): StaffPrincipal | null {
  if (!row || row.revoked_at) return null;
  if (Date.parse(row.expires_at) <= nowMs) return null;
  if (Date.parse(row.last_seen_at) + STAFF_SESSION_IDLE_SECONDS * 1000 <= nowMs) return null;

  if (row.staff_type === "admin") {
    if (!currentAdminCredential || !safeEqual(row.credential_version, currentAdminCredential)) return null;
    return { type: "admin", sessionId: row.id };
  }

  const u = Array.isArray(row.approved_users) ? (row.approved_users[0] ?? null) : row.approved_users;
  if (!u || !u.is_active) return null;
  if (String(u.session_version) !== row.credential_version) return null;
  if (u.role !== "partner" && u.role !== "catalog_contributor") return null;
  return {
    type: "approved",
    sessionId: row.id,
    user: { id: u.id, email: u.email, full_name: u.full_name, access_level: u.access_level, role: u.role },
  };
}

/** Verify a raw cookie token. Null for anything not a live, current session. Never throws. */
export async function verifyStaffToken(token: string | undefined | null): Promise<StaffPrincipal | null> {
  if (!looksLikeStaffToken(token)) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("staff_sessions")
      .select(
        "id, staff_type, credential_version, expires_at, last_seen_at, revoked_at, approved_users(id, email, full_name, access_level, role, is_active, session_version)"
      )
      .eq("token_hash", hashStaffToken(token))
      .maybeSingle();
    if (error) {
      console.error("[staff-auth] session lookup failed", { code: error.code });
      return null;
    }
    const now = Date.now();
    const principal = evaluateStaffSession(data as unknown as SessionRow | null, now, adminCredentialVersion());
    if (principal && data && now - Date.parse((data as unknown as SessionRow).last_seen_at) > LAST_SEEN_REFRESH_MS) {
      // Sliding idle window; best effort, never blocks the request.
      void supabaseAdmin
        .from("staff_sessions")
        .update({ last_seen_at: new Date(now).toISOString() })
        .eq("id", principal.sessionId)
        .then(() => undefined, () => undefined);
    }
    return principal;
  } catch {
    return null;
  }
}

export async function revokeStaffSessionByToken(token: string | undefined | null, reason: string): Promise<void> {
  if (!looksLikeStaffToken(token)) return;
  await supabaseAdmin
    .from("staff_sessions")
    .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
    .eq("token_hash", hashStaffToken(token))
    .is("revoked_at", null);
}

export async function revokeStaffSessionById(id: string, reason: string): Promise<number> {
  const { data } = await supabaseAdmin
    .from("staff_sessions")
    .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
    .eq("id", id)
    .is("revoked_at", null)
    .select("id");
  return data?.length ?? 0;
}

export async function revokeStaffSessionsForUser(approvedUserId: string, reason: string): Promise<number> {
  const { data } = await supabaseAdmin
    .from("staff_sessions")
    .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
    .eq("approved_user_id", approvedUserId)
    .is("revoked_at", null)
    .select("id");
  return data?.length ?? 0;
}

/** Revoke every live staff session (optionally keeping the caller's own). */
export async function revokeAllStaffSessions(reason: string, exceptSessionId?: string): Promise<number> {
  let q = supabaseAdmin
    .from("staff_sessions")
    .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
    .is("revoked_at", null);
  if (exceptSessionId) q = q.neq("id", exceptSessionId);
  const { data } = await q.select("id");
  return data?.length ?? 0;
}

export function summarizeUserAgent(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

// ── Login rate limits (DB-backed, shared with customer auth limiter) ────────

export const STAFF_LOGIN_RULES = {
  perIp: { bucket: "staff_login_ip_15m", windowSeconds: 900, max: 10 },
  perAccount: { bucket: "staff_login_account_15m", windowSeconds: 900, max: 8 },
} as const;
