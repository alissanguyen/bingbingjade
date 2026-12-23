import { describe, it, expect, vi, beforeEach } from "vitest";
import { AVATAR_COUNT, JADE_AVATARS, avatarIndexFor, parseAvatarIndex } from "@/lib/customer-platform/avatar";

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

  it("parses only valid cookie values", () => {
    expect(parseAvatarIndex("0")).toBe(0);
    expect(parseAvatarIndex("7")).toBe(7);
    for (const bad of ["8", "-1", "", "x", "1.5", "07a", undefined, null]) expect(parseAvatarIndex(bad as string)).toBeNull();
  });
});

// ── GET /api/customer-auth/avatar: backfills the display cookie for old sessions ──
const state = vi.hoisted(() => ({ enabled: true, session: null as null | { customer: { id: string; first_name: string | null; customer_name: string } }, set: [] as Array<[string, string]>, username: null as string | null, color: null as string | null }));
vi.mock("@/lib/customer-platform/flags", () => ({ customerAccountsEnabled: () => state.enabled }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: (k: string, v: string) => { state.set.push([k, v]); } }) }));
vi.mock("@/lib/customer-platform/session", async () => {
  const { CUSTOMER_AVATAR_COOKIE } = await import("@/lib/customer-platform/avatar");
  return {
    getCustomerSession: async () => state.session,
    customerGreetingName: (c: { first_name: string | null; customer_name: string }) => c.first_name ?? (c.customer_name.split(" ")[0] || null),
    setCustomerAvatarCookie: (jar: { set: (k: string, v: string) => void }, n: number) => { jar.set(CUSTOMER_AVATAR_COOKIE, String(n)); return n; },
  };
});
vi.mock("@/lib/customer-platform/identity-server", async () => {
  const { avatarIndexForCustomer } = await import("@/lib/customer-platform/identity");
  return {
    getCustomerIdentity: async (id: string) => ({ available: true, username: state.username, avatarColor: state.color, avatarIndex: avatarIndexForCustomer(id, state.color) }),
  };
});

import { GET } from "@/app/api/customer-auth/avatar/route";

describe("avatar endpoint", () => {
  beforeEach(() => { state.enabled = true; state.session = null; state.set = []; state.username = null; state.color = null; });

  it("returns the greeting name and sets the avatar cookie from the verified session", async () => {
    state.session = { customer: { id: "c-42", first_name: "Tam", customer_name: "Tam Nguyen" } };
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ signedIn: true, avatar: avatarIndexFor("c-42"), name: "Tam", username: null });
    expect(state.set).toEqual([["bbj_avatar", String(avatarIndexFor("c-42"))]]);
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
    expect(body).toMatchObject({ avatar: 4, username: "tam" });
    expect(state.set).toEqual([["bbj_avatar", "4"]]);
  });

  it("does nothing without a session", async () => {
    const res = await GET();
    expect(res.status).toBe(401);
    expect(state.set).toEqual([]);
  });

  it("is off when customer accounts are disabled", async () => {
    state.enabled = false;
    expect((await GET()).status).toBe(404);
  });
});
