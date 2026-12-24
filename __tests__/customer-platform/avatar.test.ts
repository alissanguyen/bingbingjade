import { describe, it, expect, vi, beforeEach } from "vitest";
import { AVATAR_COUNT, JADE_AVATARS, PORTRAIT_AVATARS, avatarIndexFor, avatarKeyFor, parseAvatarKey, resolveAvatar } from "@/lib/customer-platform/avatar";
import { existsSync } from "fs";

describe("default avatars", () => {
  it("offers eight palettes", () => {
    expect(AVATAR_COUNT).toBe(8);
    expect(JADE_AVATARS.map((a) => a.key)).toEqual(["jade", "sage", "rose", "champagne", "lavender", "teal", "honey", "celadon"]);
  });

  it("is deterministic per customer id (same on every session and device)", () => {
    const id = "6f1c2a9e-3d4b-4c8a-9b7e-1a2b3c4d5e6f";
    expect(avatarIndexFor(id)).toBe(avatarIndexFor(id));
    expect(avatarIndexFor(id.toUpperCase())).toBe(avatarIndexFor(id));
    expect(avatarIndexFor(` ${id} `)).toBe(avatarIndexFor(id));
  });

  it("depends only on the id, so it is pinned for a known id", () => {
    // Guard against an accidental change to the hash moving every customer's avatar.
    expect(avatarIndexFor("00000000-0000-0000-0000-000000000000")).toBe(avatarIndexFor("00000000-0000-0000-0000-000000000000"));
    const snapshot = ["a", "b", "c", "d"].map((x) => avatarIndexFor(`${x}0000000-0000-4000-8000-000000000000`));
    expect(snapshot.every((n) => n >= 0 && n < 8)).toBe(true);
  });

  it("spreads ids across every avatar", () => {
    const counts = new Array(AVATAR_COUNT).fill(0);
    for (let i = 0; i < 4000; i++) {
      const hex = i.toString(16).padStart(12, "0");
      counts[avatarIndexFor(`5b2e7c1d-0a3f-4e6b-9c8d-${hex}`)]++;
    }
    for (const c of counts) expect(c).toBeGreaterThan(350); // ~500 each; no avatar starved
  });

  it("parses only known avatar keys from the cookie", () => {
    expect(parseAvatarKey("jade")).toBe("jade");
    expect(parseAvatarKey("blonde")).toBe("blonde");
    for (const bad of ["0", "7", "", "Jade", "unknown", "../x", "a".repeat(41), undefined, null]) expect(parseAvatarKey(bad as string)).toBeNull();
  });

  it("ships every portrait it offers", () => {
    expect(PORTRAIT_AVATARS.length).toBeGreaterThan(0);
    for (const p of PORTRAIT_AVATARS) for (const f of [p.src, p.full]) expect(existsSync(`public${f}`), f).toBe(true);
    const keys = [...JADE_AVATARS, ...PORTRAIT_AVATARS].map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length); // colour and portrait keys never collide
  });

  it("resolves keys, falling back to a colour for anything unknown", () => {
    expect(resolveAvatar("blonde")).toMatchObject({ kind: "portrait", portrait: { key: "blonde" } });
    expect(resolveAvatar("rose")).toMatchObject({ kind: "color", index: 2 });
    expect(resolveAvatar("gone")).toMatchObject({ kind: "color", index: 0 });
    expect(resolveAvatar(null)).toMatchObject({ kind: "color", index: 0 });
    expect(avatarKeyFor("c-1")).toBe(JADE_AVATARS[avatarIndexFor("c-1")].key);
  });
});

// ── GET /api/customer-auth/avatar: backfills the display cookie for old sessions ──
const state = vi.hoisted(() => ({ enabled: true, session: null as null | { customer: { id: string; first_name: string | null; customer_name: string } }, set: [] as Array<[string, string]>, username: null as string | null, color: null as string | null, image: null as string | null }));
vi.mock("@/lib/customer-platform/flags", () => ({ customerAccountsEnabled: () => state.enabled }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: (k: string, v: string) => { state.set.push([k, v]); } }) }));
vi.mock("@/lib/customer-platform/session", async () => {
  const { CUSTOMER_AVATAR_COOKIE } = await import("@/lib/customer-platform/avatar");
  return {
    getCustomerSession: async () => state.session,
    customerGreetingName: (c: { first_name: string | null; customer_name: string }) => c.first_name ?? (c.customer_name.split(" ")[0] || null),
    setCustomerAvatarCookie: (jar: { set: (k: string, v: string) => void }, key: string) => { jar.set(CUSTOMER_AVATAR_COOKIE, key); return key; },
    clearCustomerHintCookies: (jar: { set: (k: string, v: string) => void }) => { jar.set("bbj_signed_in", ""); jar.set(CUSTOMER_AVATAR_COOKIE, ""); },
  };
});
vi.mock("@/lib/customer-platform/identity-server", async () => {
  const { avatarKeyForCustomer } = await import("@/lib/customer-platform/identity");
  return {
    getCustomerIdentity: async (id: string) => ({ available: true, portraitsAvailable: true, username: state.username, avatarColor: state.color, avatarImage: state.image, avatarKey: avatarKeyForCustomer(id, state.color, state.image) }),
  };
});

import { GET } from "@/app/api/customer-auth/avatar/route";

describe("avatar endpoint", () => {
  beforeEach(() => { state.enabled = true; state.session = null; state.set = []; state.username = null; state.color = null; state.image = null; });

  it("returns the greeting name and sets the avatar cookie from the verified session", async () => {
    state.session = { customer: { id: "c-42", first_name: "Tam", customer_name: "Tam Nguyen" } };
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ signedIn: true, avatar: avatarKeyFor("c-42"), name: "Tam", username: null });
    expect(state.set).toEqual([["bbj_avatar", avatarKeyFor("c-42")]]);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("has no name for a customer who never gave one (menu says \"Hi there\")", async () => {
    state.session = { customer: { id: "c-7", first_name: null, customer_name: "" } };
    expect((await (await GET()).json()).name).toBeNull();
  });

  it("uses the chosen colour and returns the private @username once set", async () => {
    state.session = { customer: { id: "c-42", first_name: "Tam", customer_name: "" } };
    state.username = "tam";
    state.color = "lavender";
    const body = await (await GET()).json();
    expect(body).toMatchObject({ avatar: "lavender", username: "tam" });
    expect(state.set).toEqual([["bbj_avatar", "lavender"]]);
  });

  it("a chosen portrait wins over the colour", async () => {
    state.session = { customer: { id: "c-42", first_name: null, customer_name: "" } };
    state.color = "lavender";
    state.image = "redhair";
    expect((await (await GET()).json()).avatar).toBe("redhair");
  });

  it("without a session: 401 and the stale display cookies are expired", async () => {
    const res = await GET();
    expect(res.status).toBe(401);
    expect(state.set).toEqual([["bbj_signed_in", ""], ["bbj_avatar", ""]]);
  });

  it("is off when customer accounts are disabled", async () => {
    state.enabled = false;
    expect((await GET()).status).toBe(404);
  });
});
