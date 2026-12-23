import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { avatarKeyFor } from "@/lib/customer-platform/avatar";
import { avatarKeyForCustomer, normalizeUsername, parseAvatarColor, parseAvatarImage, parseUsername } from "@/lib/customer-platform/identity";

describe("username rules (mirror customers_username_format)", () => {
  it("normalizes a leading @, case and spaces", () => {
    expect(normalizeUsername("  @@Tam.Nguyen ")).toBe("tam.nguyen");
    expect(parseUsername("@Jade_Lover")).toEqual({ ok: true, value: "jade_lover" });
  });

  it("clears with empty or null", () => {
    expect(parseUsername("")).toEqual({ ok: true, value: null });
    expect(parseUsername("  @ ")).toEqual({ ok: true, value: null });
    expect(parseUsername(null)).toEqual({ ok: true, value: null });
  });

  it.each(["ab", "a".repeat(21), "tam nguyen", "tam-nguyen", "tám", ".tam", "tam_", "tam..ng", "tam._ng", "admin", "BingBingJade"])(
    "rejects %s",
    (u) => expect(parseUsername(u).ok).toBe(false),
  );

  it.each(["tam", "tam.nguyen", "jade_lover_99", "a1b", "x".repeat(20)])("accepts %s", (u) => {
    expect(parseUsername(u)).toEqual({ ok: true, value: u });
  });

  it("agrees with the database constraint regex", () => {
    const db = (u: string) => /^[a-z0-9][a-z0-9._]{1,18}[a-z0-9]$/.test(u) && !/[._]{2}/.test(u);
    for (const u of ["tam", "tam.nguyen", "a._b", "ab", "x".repeat(20), "x".repeat(21), "_ab", "ab.", "a..b", "jade_lover_99"]) {
      const app = parseUsername(u);
      expect(app.ok && app.value === u, u).toBe(db(u));
    }
  });

  it("rejects non-strings", () => {
    expect(parseUsername(42).ok).toBe(false);
  });
});

describe("avatar colour", () => {
  it("accepts only the palette keys, or null to reset", () => {
    expect(parseAvatarColor("rose")).toEqual({ ok: true, value: "rose" });
    expect(parseAvatarColor(null)).toEqual({ ok: true, value: null });
    expect(parseAvatarColor("")).toEqual({ ok: true, value: null });
    expect(parseAvatarColor("#ff0000").ok).toBe(false);
    expect(parseAvatarColor("red").ok).toBe(false);
  });

  it("uses the chosen portrait, else the chosen colour, else the id-derived one", () => {
    expect(avatarKeyForCustomer("c-1", "jade", "blonde")).toBe("blonde");
    expect(avatarKeyForCustomer("c-1", "celadon", null)).toBe("celadon");
    expect(avatarKeyForCustomer("c-1", "celadon", "removed-portrait")).toBe("celadon");
    expect(avatarKeyForCustomer("c-1", null, null)).toBe(avatarKeyFor("c-1"));
    expect(avatarKeyForCustomer("c-1", "unknown", null)).toBe(avatarKeyFor("c-1"));
  });

  it("accepts only shipped portraits, or null to clear", () => {
    expect(parseAvatarImage("curly")).toEqual({ ok: true, value: "curly" });
    expect(parseAvatarImage(null)).toEqual({ ok: true, value: null });
    expect(parseAvatarImage("../../etc").ok).toBe(false);
    expect(parseAvatarImage("rose").ok).toBe(false); // a colour is not a portrait
  });
});

// ── PATCH /api/account/identity ──────────────────────────────────────────────
const st = vi.hoisted(() => ({
  session: { customer: { id: "c-1" } } as null | { customer: { id: string } },
  allowed: true,
  updates: [] as Record<string, unknown>[],
  result: { data: { username: "tam", avatar_color: "rose" }, error: null } as { data: Record<string, unknown> | null; error: { code: string } | null },
  cookies: [] as Array<[string, string]>,
  storedImage: null as string | null,
}));
vi.mock("@/lib/customer-platform/api", () => ({
  NO_STORE: { "Cache-Control": "no-store" },
  customerApiGuard: async () => (st.session ? { session: st.session } : { response: new Response(JSON.stringify({ error: "Please sign in again." }), { status: 401 }) }),
  phase2WriteAllowed: async () => st.allowed,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: (k: string, v: string) => { st.cookies.push([k, v]); } }) }));
vi.mock("@/lib/customer-platform/session", () => ({
  setCustomerAvatarCookie: (jar: { set: (k: string, v: string) => void }, key: string) => { jar.set("bbj_avatar", key); return key; },
}));
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: () => ({
      update: (u: Record<string, unknown>) => {
        st.updates.push(u);
        const chain = { eq: () => chain, select: () => chain, single: async () => st.result };
        return chain;
      },
      select: () => {
        const chain = { eq: () => chain, maybeSingle: async () => ({ data: { avatar_image: st.storedImage }, error: null }) };
        return chain;
      },
    }),
  },
}));

import { PATCH } from "@/app/api/account/identity/route";

const patch = (body: unknown) =>
  PATCH(new NextRequest("https://shop.test/api/account/identity", { method: "PATCH", headers: { "content-type": "application/json", origin: "https://shop.test", host: "shop.test" }, body: JSON.stringify(body) }));

describe("identity endpoint", () => {
  beforeEach(() => {
    st.session = { customer: { id: "c-1" } };
    st.allowed = true;
    st.updates = [];
    st.cookies = [];
    st.result = { data: { username: "tam", avatar_color: "rose" }, error: null };
    st.storedImage = null;
  });

  it("saves a portrait and sets the cookie to it", async () => {
    st.result = { data: { username: "tam", avatar_color: "rose", avatar_image: "pink" }, error: null };
    const res = await patch({ avatar_image: "pink" });
    expect(res.status).toBe(200);
    expect((await res.json()).avatar).toBe("pink");
    expect(st.cookies).toEqual([["bbj_avatar", "pink"]]);
    expect(st.updates[0]).toMatchObject({ avatar_image: "pink" });
  });

  it("rejects an unknown portrait without writing", async () => {
    expect((await patch({ avatar_image: "someone-else.png" })).status).toBe(400);
    expect(st.updates).toEqual([]);
  });

  it("keeps a stored portrait when only the username changes", async () => {
    st.storedImage = "glamour";
    const res = await patch({ username: "tam" });
    expect((await res.json()).avatar).toBe("glamour");
  });

  it("saves only username and avatar_color, normalized, and updates the avatar cookie", async () => {
    const res = await patch({ username: "@Tam", avatar_color: "rose", first_name: "Hacker", customer_email: "x@y.z" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: "tam", avatar_color: "rose", avatar_image: null, avatar: "rose" });
    const { profile_updated_at, ...written } = st.updates[0];
    expect(written).toEqual({ username: "tam", avatar_color: "rose" });
    expect(typeof profile_updated_at).toBe("string");
    expect(st.cookies).toEqual([["bbj_avatar", "rose"]]);
  });

  it("rejects an invalid username or colour without writing", async () => {
    expect((await patch({ username: "a b" })).status).toBe(400);
    expect((await patch({ avatar_color: "#000" })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect(st.updates).toEqual([]);
  });

  it("reports a taken username", async () => {
    st.result = { data: null, error: { code: "23505" } };
    const res = await patch({ username: "taken" });
    expect(res.status).toBe(409);
    expect((await res.json()).field).toBe("username");
    expect(st.cookies).toEqual([]);
  });

  it("is unavailable (not an error page) before migration_155", async () => {
    st.result = { data: null, error: { code: "42703" } };
    expect((await patch({ avatar_color: "sage" })).status).toBe(503);
  });

  it("is rate limited", async () => {
    st.allowed = false;
    expect((await patch({ username: "tam" })).status).toBe(429);
    expect(st.updates).toEqual([]);
  });

  it("requires a session", async () => {
    st.session = null;
    expect((await patch({ username: "tam" })).status).toBe(401);
  });
});
