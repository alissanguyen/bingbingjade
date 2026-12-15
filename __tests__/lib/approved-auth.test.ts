import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// approved-auth.ts imports supabase-admin at module scope (for getSessionUser's
// DB lookup) — stub it out so this file doesn't need real Supabase env vars.
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));

import { pbkdf2Sync } from "crypto";
import {
  hashPassword,
  verifyPassword,
  passwordNeedsRehash,
  PASSWORD_ITERATIONS,
  isAdmin,
  isApproved,
  isCatalogContributor,
  type SessionUser,
} from "@/lib/approved-auth";

describe("password hashing", () => {
  it("verifies a correct password", () => {
    const stored = hashPassword("correct horse battery staple");
    expect(verifyPassword("correct horse battery staple", stored)).toBe(true);
  });

  it("rejects an incorrect password", () => {
    const stored = hashPassword("correct horse battery staple");
    expect(verifyPassword("wrong password", stored)).toBe(false);
  });

  it("rejects a malformed stored hash", () => {
    expect(verifyPassword("anything", "not-a-valid-hash")).toBe(false);
  });
});

describe("password hashing policy", () => {
  it("new hashes use the versioned format with the current iteration count", () => {
    const stored = hashPassword("pw-123456");
    expect(stored.startsWith(`pbkdf2_sha256$${PASSWORD_ITERATIONS}$`)).toBe(true);
    expect(PASSWORD_ITERATIONS).toBeGreaterThanOrEqual(600_000);
    expect(passwordNeedsRehash(stored)).toBe(false);
  });

  it("still verifies legacy salt:hash (100k) hashes and flags them for upgrade", () => {
    const salt = "abcdef0123456789abcdef0123456789";
    const legacy = `${salt}:${pbkdf2Sync("legacy-pass", salt, 100_000, 64, "sha256").toString("hex")}`;
    expect(verifyPassword("legacy-pass", legacy)).toBe(true);
    expect(verifyPassword("wrong", legacy)).toBe(false);
    expect(passwordNeedsRehash(legacy)).toBe(true);
  });

  it("rejects tampered iteration counts and non-string input", () => {
    const stored = hashPassword("pw-123456");
    expect(verifyPassword("pw-123456", stored.replace(`$${PASSWORD_ITERATIONS}$`, "$1$"))).toBe(false);
    expect(verifyPassword(undefined as unknown as string, stored)).toBe(false);
  });
});

describe("role predicates", () => {
  const admin: SessionUser = { type: "admin" };
  const partner: SessionUser = {
    type: "approved",
    user: { id: "u1", email: "p@x.com", full_name: "Partner", access_level: "standard", role: "partner" },
  };
  const employee: SessionUser = {
    type: "approved",
    user: { id: "u2", email: "e@x.com", full_name: "Employee", access_level: "standard", role: "catalog_contributor" },
  };

  it("isAdmin is true only for admin sessions", () => {
    expect(isAdmin(admin)).toBe(true);
    expect(isAdmin(partner)).toBe(false);
    expect(isAdmin(employee)).toBe(false);
    expect(isAdmin(null)).toBe(false);
  });

  it("isApproved is true only for partner sessions — this is the choke point that locks catalog_contributor out of ~100 legacy admin routes", () => {
    expect(isApproved(partner)).toBe(true);
    expect(isApproved(employee)).toBe(false);
    expect(isApproved(admin)).toBe(false);
    expect(isApproved(null)).toBe(false);
  });

  it("isCatalogContributor is true only for catalog_contributor sessions", () => {
    expect(isCatalogContributor(employee)).toBe(true);
    expect(isCatalogContributor(partner)).toBe(false);
    expect(isCatalogContributor(admin)).toBe(false);
    expect(isCatalogContributor(null)).toBe(false);
  });

  it("no session is ever both isApproved and isCatalogContributor", () => {
    for (const s of [admin, partner, employee, null]) {
      expect(isApproved(s) && isCatalogContributor(s)).toBe(false);
    }
  });
});
