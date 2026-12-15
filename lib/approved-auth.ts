/**
 * Staff authentication helpers (admin, partners, catalog contributors).
 *
 * Sessions: opaque, server-side, revocable — see lib/staff-session.ts.
 * The legacy cookies (admin_session = raw ADMIN_PASSWORD, approved_session =
 * HMAC keyed by ADMIN_PASSWORD) are no longer accepted anywhere.
 *
 * getSessionUser() resolves the staff_sessions row on every call: expiry,
 * revocation, is_active, session_version (password change / suspension /
 * "revoke sessions") and, for the admin, the current ADMIN_PASSWORD are all
 * re-checked. The role always comes from approved_users, never the cookie.
 *
 * Passwords: PBKDF2-SHA256, 600,000 iterations, 16-byte salt, stored as
 * "pbkdf2_sha256$600000$<salt>$<hash>". Legacy "salt:hash" (100,000
 * iterations) is still verified and is upgraded on the next successful login.
 *
 * SERVER-ONLY — never import this in client components.
 */

import { pbkdf2Sync, randomBytes, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { STAFF_SESSION_COOKIE, verifyStaffToken, type StaffRole, type StaffUser } from "./staff-session";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ApprovedRole = StaffRole;

export type ApprovedUser = StaffUser;

export type SessionUser =
  | { type: "admin"; sessionId?: string }
  | { type: "approved"; user: ApprovedUser; sessionId?: string };

// ── Password helpers ───────────────────────────────────────────────────────────

export const PASSWORD_ITERATIONS = 600_000;
const LEGACY_ITERATIONS = 100_000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(password, salt, PASSWORD_ITERATIONS, 64, "sha256").toString("hex");
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${salt}$${hash}`;
}

function parseStored(stored: string): { salt: string; hash: string; iterations: number } | null {
  if (typeof stored !== "string") return null;
  if (stored.startsWith("pbkdf2_sha256$")) {
    const [, iter, salt, hash] = stored.split("$");
    const iterations = Number(iter);
    if (!salt || !hash || !Number.isInteger(iterations) || iterations < LEGACY_ITERATIONS || iterations > 5_000_000) return null;
    return { salt, hash, iterations };
  }
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return null;
  return { salt, hash, iterations: LEGACY_ITERATIONS };
}

export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseStored(stored);
  if (!parsed || typeof password !== "string") return false;
  const expected = Buffer.from(parsed.hash, "hex");
  if (expected.length === 0) return false;
  const attempt = pbkdf2Sync(password, parsed.salt, parsed.iterations, expected.length, "sha256");
  return attempt.length === expected.length && timingSafeEqual(attempt, expected);
}

/** True when a stored hash uses fewer iterations than current policy (rehash after login). */
export function passwordNeedsRehash(stored: string): boolean {
  const parsed = parseStored(stored);
  return !parsed || parsed.iterations < PASSWORD_ITERATIONS;
}

// ── Main session resolver ─────────────────────────────────────────────────────

/**
 * Determine the current staff user from the request's staff session cookie.
 * Returns null when unauthenticated, expired, revoked or restricted.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const principal = await verifyStaffToken(cookieStore.get(STAFF_SESSION_COOKIE)?.value);
  if (!principal) return null;
  if (principal.type === "admin") return { type: "admin", sessionId: principal.sessionId };
  return { type: "approved", user: principal.user, sessionId: principal.sessionId };
}

/** Admin-only gate for API routes. */
export async function requireAdminSession(): Promise<boolean> {
  return isAdmin(await getSessionUser());
}

/** Returns true only when the session belongs to the site admin. */
export function isAdmin(session: SessionUser | null): session is Extract<SessionUser, { type: "admin" }> {
  return session?.type === "admin";
}

/**
 * Returns true when the session belongs to a legacy "partner" approved user
 * — the trusted role with broad visibility (orders, customers, vendors,
 * pricing). Deliberately excludes catalog_contributor: this is the single
 * choke point that keeps the ~100 existing `app/api/admin/**` routes that
 * gate on isApproved()/getSessionUser() closed to the new, far more
 * restricted employee role without having to audit every route individually.
 *
 * Declared as a type predicate (not just `boolean`) so `if (isApproved(session))`
 * also narrows `session.user` for TypeScript — this is a type-level-only
 * change, the runtime check is unchanged, so every existing call site keeps
 * working exactly as before.
 */
export function isApproved(session: SessionUser | null): session is Extract<SessionUser, { type: "approved" }> {
  return session?.type === "approved" && session.user.role === "partner";
}

/** Returns true when the session belongs to a Catalog Contributor employee. */
export function isCatalogContributor(session: SessionUser | null): session is Extract<SessionUser, { type: "approved" }> {
  return session?.type === "approved" && session.user.role === "catalog_contributor";
}

/** created_by value for an approved-user-created record. */
export function approvedCreatedBy(userId: string): string {
  return `approved:${userId}`;
}
