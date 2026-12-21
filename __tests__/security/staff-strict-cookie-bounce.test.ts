import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

// The staff cookie is SameSite=Strict, so a cross-site navigation (or an iOS
// reload of a tab first opened from another app) arrives without it. The
// middleware must bounce once through a same-origin page instead of sending a
// logged-in admin to /admin-login, and must not loop when there is no session.

vi.mock("@/lib/staff-session", () => ({
  STAFF_SESSION_COOKIE: "staff",
  verifyStaffToken: async (t: string | undefined) => (t === "good" ? { type: "admin", sessionId: "s1" } : null),
}));

import { middleware } from "@/middleware";

function nav(path: string, opts: { site?: string; cookie?: string } = {}) {
  const headers: Record<string, string> = { "sec-fetch-dest": "document", accept: "text/html" };
  if (opts.site) headers["sec-fetch-site"] = opts.site;
  if (opts.cookie) headers.cookie = opts.cookie;
  return new NextRequest(`https://shop.test${path}`, { headers });
}

describe("staff SameSite=Strict bounce", () => {
  it("bounces a cookieless cross-site navigation through a same-origin page", async () => {
    const res = await middleware(nav("/add?x=1", { site: "cross-site" }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('location.replace("/add?x=1")');
    expect(res.headers.get("set-cookie")).toContain("bbj_strict_bounce=1");
  });

  it("bounces a reload that carries no fetch-metadata", async () => {
    const res = await middleware(nav("/add"));
    expect(res.status).toBe(200);
  });

  it("goes to login after one bounce when there is still no session", async () => {
    const res = await middleware(nav("/add", { site: "same-origin", cookie: "bbj_strict_bounce=1" }));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/admin-login?from=%2Fadd");
  });

  it("goes straight to login for a same-origin navigation without a cookie", async () => {
    const res = await middleware(nav("/add", { site: "same-origin" }));
    expect(res.status).toBe(307);
  });

  it("does not bounce when a (dead) staff cookie was sent", async () => {
    const res = await middleware(nav("/add", { site: "cross-site", cookie: "staff=bad" }));
    expect(res.status).toBe(307);
  });

  it("lets a live session through and clears the marker", async () => {
    const res = await middleware(nav("/add", { site: "same-origin", cookie: "staff=good; bbj_strict_bounce=1" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("set-cookie")).toMatch(/bbj_strict_bounce=;/);
  });

  it("does not bounce non-document requests", async () => {
    const res = await middleware(new NextRequest("https://shop.test/add", { method: "POST" }));
    expect(res.status).toBe(307);
  });
});
