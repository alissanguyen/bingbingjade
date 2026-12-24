/**
 * Security remediation regression tests (2026-12-15).
 *
 * Covers: staff sessions (legacy cookies rejected, revocation, password change,
 * restriction, admin password change), constant-time admin password check,
 * customer-specific benefits bound to their owner, legacy credit never
 * auto-applied, order view keys, migration 150, and repository-wide guards
 * that stop the original classes of vulnerability from coming back.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";

// ── Fake supabase-admin: per-table canned rows, records every table touched ──
const db = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  counts: {} as Record<string, number>,
  touched: [] as string[],
}));
vi.mock("@/lib/supabase-admin", () => {
  const builder = (table: string) => {
    const result = () => ({ data: db.rows[table] ?? null, error: null, count: db.counts[table] ?? 0 });
    const b: Record<string, unknown> = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") return (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res);
          if (prop === "maybeSingle" || prop === "single") return () => Promise.resolve(result());
          return () => b;
        },
      }
    );
    return b;
  };
  return {
    supabaseAdmin: {
      from: (t: string) => {
        db.touched.push(t);
        return builder(t);
      },
      rpc: () => Promise.resolve({ data: true, error: null }),
    },
  };
});

import {
  evaluateStaffSession,
  adminCredentialVersion,
  adminPasswordMatches,
  looksLikeStaffToken,
  staffCookieOptions,
  STAFF_SESSION_IDLE_SECONDS,
  type SessionRow,
} from "@/lib/staff-session";
import { validateDiscount, EMAIL_REQUIRED_FOR_CODE, LEGACY_CREDIT_AUTO_APPLY_ENABLED } from "@/lib/discount";
import { isValidOrderViewKey, orderViewKey, orderTrackUrl } from "@/lib/order-view-access";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) continue;
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel);
  }
  return out;
}
const SOURCE = [...walk("app"), ...walk("lib"), "middleware.ts"];

const OLD_ENV = { ...process.env };
afterAll(() => { process.env = OLD_ENV; });
process.env.ADMIN_PASSWORD = "current-admin-password";
process.env.CUSTOMER_AUTH_SECRET = "test-customer-auth-secret";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
function adminRow(over: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "s-admin",
    staff_type: "admin",
    credential_version: adminCredentialVersion()!,
    expires_at: iso(NOW + 3600_000),
    last_seen_at: iso(NOW - 60_000),
    revoked_at: null,
    approved_users: null,
    ...over,
  };
}
function staffRow(user: Partial<NonNullable<Exclude<SessionRow["approved_users"], unknown[]>>> = {}, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "s-staff",
    staff_type: "approved",
    credential_version: "3",
    expires_at: iso(NOW + 3600_000),
    last_seen_at: iso(NOW - 60_000),
    revoked_at: null,
    approved_users: {
      id: "u1", email: "p@example.com", full_name: "Partner", access_level: "standard",
      role: "partner", is_active: true, session_version: 3, ...user,
    },
    ...over,
  };
}

// ── Staff sessions ───────────────────────────────────────────────────────────
describe("staff sessions", () => {
  const cred = () => adminCredentialVersion();

  it("accepts a live admin session bound to the current admin password", () => {
    expect(evaluateStaffSession(adminRow(), NOW, cred())).toEqual({ type: "admin", sessionId: "s-admin" });
  });

  it("changing ADMIN_PASSWORD invalidates existing admin sessions", () => {
    const row = adminRow();
    process.env.ADMIN_PASSWORD = "rotated-password";
    expect(evaluateStaffSession(row, NOW, cred())).toBeNull();
    process.env.ADMIN_PASSWORD = "current-admin-password";
    expect(evaluateStaffSession(row, NOW, cred())).not.toBeNull();
  });

  it("the stored admin credential is keyed — not the password nor its plain sha256", () => {
    const v = cred()!;
    expect(v).not.toContain("current-admin-password");
    expect(createHash("sha256").update("current-admin-password").digest("hex").startsWith(v)).toBe(false);
  });

  it("rejects revoked, expired and idle sessions", () => {
    expect(evaluateStaffSession(adminRow({ revoked_at: iso(NOW - 1) }), NOW, cred())).toBeNull();
    expect(evaluateStaffSession(adminRow({ expires_at: iso(NOW - 1) }), NOW, cred())).toBeNull();
    expect(evaluateStaffSession(adminRow({ last_seen_at: iso(NOW - STAFF_SESSION_IDLE_SECONDS * 1000 - 1) }), NOW, cred())).toBeNull();
    expect(evaluateStaffSession(null, NOW, cred())).toBeNull();
  });

  it("partner session works and takes its role from the database row", () => {
    const p = evaluateStaffSession(staffRow(), NOW, cred());
    expect(p?.type).toBe("approved");
    if (p?.type === "approved") expect(p.user.role).toBe("partner");
    const e = evaluateStaffSession(staffRow({ role: "catalog_contributor" }), NOW, cred());
    if (e?.type === "approved") expect(e.user.role).toBe("catalog_contributor");
  });

  it("password change / revoke (session_version bump) ends older sessions", () => {
    expect(evaluateStaffSession(staffRow({ session_version: 4 }), NOW, cred())).toBeNull();
  });

  it("restricted (inactive) staff cannot keep using an existing session", () => {
    expect(evaluateStaffSession(staffRow({ is_active: false }), NOW, cred())).toBeNull();
  });

  it("an approved session can never become an admin session, and unknown roles are refused", () => {
    expect(evaluateStaffSession(staffRow({ role: "admin" as never }), NOW, cred())).toBeNull();
    expect(evaluateStaffSession(staffRow({}, { approved_users: null }), NOW, cred())).toBeNull();
  });

  it("legacy cookie values are not even looked up", () => {
    expect(looksLikeStaffToken("current-admin-password")).toBe(false); // old admin_session
    expect(looksLikeStaffToken(`11111111-1111-1111-1111-111111111111.partner.0.${"a".repeat(64)}`)).toBe(false); // old approved_session
    expect(looksLikeStaffToken("A".repeat(43))).toBe(true);
  });

  it("admin password comparison is exact and fails closed", () => {
    expect(adminPasswordMatches("current-admin-password")).toBe(true);
    expect(adminPasswordMatches("current-admin-passwor")).toBe(false);
    expect(adminPasswordMatches("")).toBe(false);
    expect(adminPasswordMatches(undefined)).toBe(false);
    const saved = process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_PASSWORD;
    expect(adminPasswordMatches("")).toBe(false);
    expect(adminCredentialVersion()).toBeNull();
    process.env.ADMIN_PASSWORD = saved;
  });

  it("cookie is httpOnly, SameSite=Strict, path=/", () => {
    const o = staffCookieOptions();
    expect(o).toMatchObject({ httpOnly: true, sameSite: "strict", path: "/" });
    expect(read("lib/staff-session.ts")).toContain('"__Host-bbj_staff_session"');
  });
});

// ── Repository-wide guards ──────────────────────────────────────────────────
describe("no code path trusts the legacy staff cookies or the raw admin password", () => {
  it("nothing compares a cookie or header to ADMIN_PASSWORD directly", () => {
    const offenders = SOURCE.filter((f) => /[!=]==\s*process\.env\.ADMIN_PASSWORD/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it("nothing reads admin_session / approved_session for authorization", () => {
    const offenders = SOURCE.filter((f) => /cookies?\.get\(\s*["'](admin_session|approved_session)["']\s*\)/.test(read(f)) && f !== "app/api/engagement/route.ts");
    expect(offenders).toEqual([]);
    expect(read("middleware.ts")).toContain("verifyStaffToken");
    expect(read("middleware.ts")).not.toContain("ADMIN_PASSWORD");
  });

  it("no cookie is ever set to the admin password", () => {
    const offenders = SOURCE.filter((f) => /cookies?\.set\([^)]*ADMIN_PASSWORD/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it("every password-checking endpoint is rate limited", () => {
    for (const f of ["app/admin-login/actions.ts", "app/api/approved/login/route.ts", "app/api/stripe/verify-admin/route.ts"]) {
      expect(read(f), f).toContain("staffLoginAllowed(");
    }
    expect(read("app/api/stripe/verify-admin/route.ts")).toMatch(/CHECKOUT_MODE === "live"[\s\S]*404/);
  });

  it("staff password change and deactivation end sessions; hashes never reach the audit log", () => {
    const src = read("app/api/admin/approved-users/route.ts");
    expect(src).toMatch(/password_hash = hashPassword\(body\.password\);\s*\/\/[^\n]*\n\s*updates\.session_version = existing\.session_version \+ 1;/);
    expect(src).toContain('if (body.isActive === false) updates.session_version');
    expect(src).toContain('password_hash: "[changed]"');
    expect(src).toContain("revokeStaffSessionsForUser(");
  });

  it("login issues a fresh session (fixation) and clears legacy cookies", () => {
    for (const f of ["app/admin-login/actions.ts", "app/api/approved/login/route.ts"]) {
      const src = read(f);
      expect(src, f).toContain('revokeStaffSessionByToken(');
      expect(src, f).toContain("createStaffSession(");
      expect(src, f).toContain("LEGACY_STAFF_COOKIES");
    }
  });

  it("admin login never redirects off-site", () => {
    expect(read("app/admin-login/actions.ts")).toMatch(/startsWith\("\/\/"\)/);
  });
});

// ── Customer-specific benefits ──────────────────────────────────────────────
describe("customer-specific benefits are bound to their owner", () => {
  beforeEach(() => {
    db.rows = {};
    db.counts = {};
    db.touched = [];
  });
  const personal = {
    id: "camp-1", code: "THANKS-ABC", name: "Thank you", active: true, starts_at: null, ends_at: null,
    max_total_redemptions: 1, max_redemptions_per_customer: 1, new_customers_only: false,
    minimum_order_amount: null, discount_type: "fixed", discount_value: 25,
    customer_email: "owner@example.com", customer_id: "cust-owner",
  };

  it("legacy referral credit is never auto-applied from a typed email", async () => {
    expect(LEGACY_CREDIT_AUTO_APPLY_ENABLED).toBe(false);
    db.rows.customers = { id: "cust-owner", store_credit_balance: 50 };
    const r = await validateDiscount({ customerEmail: "owner@example.com", subtotalCents: 30000 });
    expect(r.valid).toBe(false);
    expect(db.touched).not.toContain("customers");
  });

  it("a personal coupon is refused for a different checkout email", async () => {
    db.rows.coupon_campaigns = personal;
    const r = await validateDiscount({ customerEmail: "attacker@example.com", discountCode: "thanks-abc", subtotalCents: 30000 });
    expect(r).toEqual({ valid: false, error: "This code is registered to a different email address." });
  });

  it("a personal coupon needs an email (hosted checkout cannot skip the check)", async () => {
    db.rows.coupon_campaigns = personal;
    const r = await validateDiscount({ customerEmail: null, discountCode: "THANKS-ABC", subtotalCents: 30000 });
    expect(r).toEqual({ valid: false, error: EMAIL_REQUIRED_FOR_CODE });
  });

  it("the owner's email still works (existing coupons keep working)", async () => {
    db.rows.coupon_campaigns = personal;
    const r = await validateDiscount({ customerEmail: "owner@example.com", discountCode: "THANKS-ABC", subtotalCents: 30000 });
    expect(r.valid).toBe(true);
    if (r.valid) expect(r.discountAmountCents).toBe(2500);
  });

  it("the verified signed-in owner can use it after an approved email change", async () => {
    db.rows.coupon_campaigns = personal;
    const r = await validateDiscount({ customerEmail: "new-address@example.com", discountCode: "THANKS-ABC", subtotalCents: 30000, verifiedCustomerId: "cust-owner" });
    expect(r.valid).toBe(true);
    const other = await validateDiscount({ customerEmail: "new-address@example.com", discountCode: "THANKS-ABC", subtotalCents: 30000, verifiedCustomerId: "cust-someone-else" });
    expect(other.valid).toBe(false);
  });

  it("general promotional campaigns are unchanged (no email needed)", async () => {
    db.rows.coupon_campaigns = { ...personal, customer_email: null, customer_id: null, code: "HOLIDAY" };
    const r = await validateDiscount({ customerEmail: null, discountCode: "HOLIDAY", subtotalCents: 30000 });
    expect(r.valid).toBe(true);
  });

  it("welcome coupon codes require the subscriber's email", async () => {
    db.rows.email_subscribers = { id: "s1", email: "sub@example.com", welcome_coupon_code: "ABC234", welcome_coupon_expires_at: null, welcome_discount_redeemed_at: null };
    expect(await validateDiscount({ customerEmail: null, discountCode: "ABC234", subtotalCents: 30000 })).toEqual({ valid: false, error: EMAIL_REQUIRED_FOR_CODE });
    const wrong = await validateDiscount({ customerEmail: "other@example.com", discountCode: "ABC234", subtotalCents: 30000 });
    expect(wrong.valid).toBe(false);
  });

  it("checkout routes pass the verified customer id, never a body field", () => {
    for (const f of ["app/api/stripe/checkout/route.ts", "app/api/stripe/hosted-checkout/route.ts"]) {
      expect(read(f), f).toContain("verifiedCustomerId: await signedInCustomerIdForCheckout()");
      expect(read(f), f).not.toMatch(/verifiedCustomerId:\s*body\./);
    }
  });
});

// ── Order page ──────────────────────────────────────────────────────────────
describe("order page access keys", () => {
  it("valid key for its own order only, case-insensitive order number", () => {
    const k = orderViewKey("BBJ-1001");
    expect(k).toHaveLength(24);
    expect(isValidOrderViewKey("bbj-1001", k)).toBe(true);
    expect(isValidOrderViewKey("BBJ-1002", k)).toBe(false);
    expect(isValidOrderViewKey("BBJ-1001", null)).toBe(false);
    expect(isValidOrderViewKey("BBJ-1001", "x".repeat(24))).toBe(false);
    expect(orderTrackUrl("https://shop.test", "BBJ-1001")).toBe(`https://shop.test/orders/BBJ-1001?k=${k}`);
  });

  it("the page hides name and tracking without a key; order emails include the key", () => {
    const page = read("app/orders/[orderNumber]/page.tsx");
    expect(page).toContain("isValidOrderViewKey(order.order_number, keyParam)");
    expect(page).toMatch(/customer_name = null/);
    expect(page).toMatch(/tracking_number = null/);
    expect(read("lib/orders.ts")).not.toMatch(/\/orders\/\$\{params\.orderNumber\}`/);
    expect(read("app/api/orders/[orderNumber]/view-access/route.ts")).toContain("consumeRate(");
  });
});

// ── Migration 150 ───────────────────────────────────────────────────────────
describe("migration_150", () => {
  const sql = read("supabase/migration_150.sql");
  const code = sql.replace(/--[^\n]*/g, "");

  it("staff_sessions is service-role only and stores hashes, not tokens", () => {
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS public\.staff_sessions/);
    expect(code).toMatch(/token_hash\s+text\s+NOT NULL UNIQUE/);
    expect(code).toContain("ALTER TABLE public.staff_sessions ENABLE ROW LEVEL SECURITY");
    expect(code).toContain("REVOKE ALL ON public.staff_sessions FROM anon, authenticated");
  });

  it("drops public storage write policies and keeps public buckets public", () => {
    expect(code).toMatch(/cmd IN \('INSERT', 'UPDATE', 'DELETE', 'ALL'\)/);
    expect(code).toMatch(/roles && ARRAY\['public', 'anon', 'authenticated'\]/);
    expect(code).toContain("DROP POLICY %I ON storage.objects");
    expect(code).not.toMatch(/UPDATE\s+storage\.buckets/i);
    expect(code).not.toMatch(/DELETE\s+FROM/i);
  });

  it("future objects are deny-by-default for anon/authenticated, server keeps access", () => {
    expect(code).toContain("REVOKE ALL ON TABLES    FROM anon, authenticated");
    expect(code).toContain("REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC");
    expect(code).toContain("GRANT EXECUTE ON FUNCTIONS TO service_role");
  });

  it("does not touch business data or earlier migrations' objects", () => {
    expect(code).not.toMatch(/\b(orders|store_credits|store_credit_ledger|coupon_campaigns|coupon_redemptions|customers)\b\s+(SET|ADD|DROP)/i);
    expect(code).not.toMatch(/DROP\s+TABLE/i);
  });
});

// ── Convention guard for every future migration ─────────────────────────────
describe("migration security conventions (150 and later)", () => {
  const files = readdirSync(join(ROOT, "supabase"))
    .filter((f) => /^migration_(\d+)\.sql$/.test(f) && Number(f.match(/\d+/)![0]) >= 150);

  it.each(files)("%s: every new table enables RLS", (f) => {
    const code = read(`supabase/${f}`).replace(/--[^\n]*/g, "");
    for (const m of code.matchAll(/CREATE TABLE IF NOT EXISTS\s+(public\.\w+)/gi)) {
      expect(code, `${f}: ${m[1]}`).toMatch(new RegExp(`ALTER TABLE ${m[1].replace(".", "\\.")} ENABLE ROW LEVEL SECURITY`, "i"));
    }
  });

  it.each(files)("%s: SECURITY DEFINER functions pin search_path and revoke public execute", (f) => {
    const code = read(`supabase/${f}`).replace(/--[^\n]*/g, "");
    for (const m of code.matchAll(/CREATE OR REPLACE FUNCTION\s+(public\.\w+)[\s\S]*?\$\$;/gi)) {
      if (!/SECURITY DEFINER/i.test(m[0])) continue;
      expect(m[0], `${f}: ${m[1]}`).toMatch(/SET search_path\s*=/i);
      expect(code, `${f}: ${m[1]}`).toMatch(new RegExp(`REVOKE[^;]*ON FUNCTION ${m[1].replace(".", "\\.")}[^;]*FROM[^;]*(PUBLIC|anon)`, "i"));
    }
  });

  it.each(files)("%s: no grants to anon/authenticated and no public storage write policy", (f) => {
    const code = read(`supabase/${f}`).replace(/--[^\n]*/g, "");
    expect(code).not.toMatch(/GRANT\s+[^;]*\bTO\s+[^;]*\b(anon|authenticated|PUBLIC)\b/i);
    expect(code).not.toMatch(/CREATE POLICY[^;]*ON storage\.objects[^;]*FOR\s+(INSERT|UPDATE|DELETE|ALL)(?![^;]*TO\s+service_role)/i);
  });
});
