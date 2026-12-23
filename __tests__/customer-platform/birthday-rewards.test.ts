import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NOTICE_DAYS, adminTargetOccurrence, automaticIssueDue, birthdayCouponCode, birthdayLockState, businessDate,
  evaluateNext, evaluateOccurrence, isoDate, nextEligibleOccurrence, nextOccurrence, noticeDays, occurrenceIn,
  type BirthdayRewardInput,
} from "@/lib/customer-platform/birthday-rewards";

// ── Fakes for the route tests ───────────────────────────────────────────────
let rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
let rpcResult: (fn: string, args: Record<string, unknown>) => { data: unknown; error: unknown } = () => ({ data: null, error: null });
function query() {
  const b: Record<string, unknown> = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === "then") return (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res);
      if (prop === "maybeSingle" || prop === "single") return () => Promise.resolve({ data: null, error: null });
      return () => b;
    },
  });
  return b;
}
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: () => query(),
    rpc: (fn: string, args: Record<string, unknown>) => { rpcCalls.push({ fn, args }); return Promise.resolve(rpcResult(fn, args)); },
  },
}));
let session: { customer: { id: string; email: string } } | null = null;
vi.mock("@/lib/customer-platform/session", () => ({
  getCustomerSession: async () => session,
  requireCustomer: async () => { throw new Error("not in tests"); },
}));
vi.mock("@/lib/customer-platform/rate-limit", () => ({ consumeRate: async () => true, hashIdentifier: () => "h", clientIp: () => "1.2.3.4" }));
let staff: { type: string; sessionId?: string } | null = null;
vi.mock("@/lib/approved-auth", () => ({
  getSessionUser: async () => staff,
  isAdmin: (s: { type?: string } | null) => s?.type === "admin",
}));
const audits: unknown[] = [];
vi.mock("@/lib/audit", () => ({ logAudit: async (e: unknown) => { audits.push(e); } }));
vi.mock("@/lib/coupon-lifecycle", () => ({ sendCouponEmail: async () => ({ ok: true, sentAt: new Date().toISOString() }), getRedemptionCounts: async () => ({}) }));

const CUST = "99999999-2222-4333-8444-555555555555";
function req(url: string, method: string, body?: unknown, origin = "https://shop.test") {
  return new Request(`https://shop.test${url}`, {
    method,
    headers: { host: "shop.test", origin, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}
const env = { ...process.env };
beforeEach(() => {
  process.env.CUSTOMER_ACCOUNTS_ENABLED = "true";
  process.env.CUSTOMER_PHASE2_FEATURES = "birthday";
  session = null;
  staff = null;
  rpcCalls = [];
  audits.length = 0;
  rpcResult = () => ({ data: null, error: null });
});
afterEach(() => { process.env = { ...env }; });

// ── Helpers ─────────────────────────────────────────────────────────────────
/** An instant at the given Los Angeles wall-clock time (handles PST/PDT). */
function la(date: string, time = "12:00"): Date {
  for (const off of ["-07:00", "-08:00"]) {
    const d = new Date(`${date}T${time}:00${off}`);
    const b = businessDate(d);
    if (isoDate(b) === date) {
      const hh = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
      if (hh === time) return d;
    }
  }
  throw new Error(`bad LA time ${date} ${time}`);
}
const s = (over: Partial<BirthdayRewardInput> = {}): BirthdayRewardInput => ({
  birth_month: 5, birth_day: 20, birthday_updated_at: la("2027-01-01").toISOString(),
  birthday_notice_grandfathered: false, birthday_rewards_suspended_at: null, birthday_notice_override_year: null, ...over,
});
const none = new Set<number>();

// ── Calendar ────────────────────────────────────────────────────────────────
describe("calendar (America/Los_Angeles)", () => {
  it("uses the Los Angeles date, not UTC", () => {
    // 2027-05-10 06:30 UTC is still May 9 in Los Angeles.
    expect(isoDate(businessDate(new Date("2027-05-10T06:30:00Z")))).toBe("2027-05-09");
    expect(isoDate(businessDate(new Date("2027-05-10T07:30:00Z")))).toBe("2027-05-10");
  });
  it("Feb 29 is celebrated Feb 28 in non-leap years, Feb 29 in leap years", () => {
    expect(isoDate(occurrenceIn(2027, 2, 29))).toBe("2027-02-28");
    expect(isoDate(occurrenceIn(2028, 2, 29))).toBe("2028-02-29");
    expect(isoDate(occurrenceIn(2100, 2, 29))).toBe("2100-02-28");
    expect(isoDate(occurrenceIn(2000, 2, 29))).toBe("2000-02-29");
  });
  it("next occurrence is today on the birthday, next year the day after", () => {
    expect(isoDate(nextOccurrence(5, 20, la("2027-05-20", "23:59")))).toBe("2027-05-20");
    expect(isoDate(nextOccurrence(5, 20, la("2027-05-21", "00:01")))).toBe("2028-05-20");
  });
  it("crosses the year end: a Jan 3 birthday seen on Dec 28 belongs to next year", () => {
    const n = nextOccurrence(1, 3, la("2026-12-28"));
    expect(isoDate(n)).toBe("2027-01-03");
  });
});

// ── 24-hour correction window and lock ──────────────────────────────────────
describe("correction window", () => {
  const first = la("2027-03-01", "10:00");
  const base = { birth_month: 5, birth_day: 20, birthday_first_provided_at: first.toISOString(), birthday_locked_at: null };
  it("no birthday: free to enter", () => {
    expect(birthdayLockState({ ...base, birth_month: null, birth_day: null }, first, false).status).toBe("none");
  });
  it("open for 24 hours from the FIRST save, not the latest edit", () => {
    const at = new Date(first.getTime() + 23 * 3600_000);
    const st = birthdayLockState(base, at, false);
    expect(st.status).toBe("open");
    if (st.status === "open") expect(st.windowEndsAt).toBe(new Date(first.getTime() + 24 * 3600_000).toISOString());
  });
  it("locked at exactly 24 hours and after", () => {
    expect(birthdayLockState(base, new Date(first.getTime() + 24 * 3600_000), false).status).toBe("locked");
    expect(birthdayLockState(base, new Date(first.getTime() + 30 * 86_400_000), false).status).toBe("locked");
  });
  it("locked immediately once any reward was issued", () => {
    expect(birthdayLockState(base, new Date(first.getTime() + 3600_000), true).status).toBe("locked");
  });
  it("locked by birthday_locked_at (admin, backfill, grandfathered)", () => {
    expect(birthdayLockState({ ...base, birthday_locked_at: first.toISOString() }, first, false).status).toBe("locked");
  });
  it("a birthday with no registration date is treated as locked", () => {
    expect(birthdayLockState({ ...base, birthday_first_provided_at: null }, first, false).status).toBe("locked");
  });
});

// ── 10-day notice and once per year ─────────────────────────────────────────
describe("eligibility", () => {
  const occ = occurrenceIn(2027, 5, 20);
  it("exactly 10 days before is eligible; 9 days is not", () => {
    expect(noticeDays(la("2027-05-10", "23:59").toISOString(), occ)).toBe(10);
    expect(evaluateOccurrence(s({ birthday_updated_at: la("2027-05-10", "23:59").toISOString() }), occ, none).eligible).toBe(true);
    const late = evaluateOccurrence(s({ birthday_updated_at: la("2027-05-11", "00:00").toISOString() }), occ, none);
    expect(late.eligible).toBe(false);
    if (!late.eligible) expect(late.reason).toBe("registered_too_late");
    expect(NOTICE_DAYS).toBe(10);
  });
  it("counts LA calendar days: a save late on May 10 LA (May 11 UTC) still qualifies", () => {
    const t = new Date("2027-05-11T05:00:00Z"); // May 10, 22:00 PDT
    expect(evaluateOccurrence(s({ birthday_updated_at: t.toISOString() }), occ, none).eligible).toBe(true);
  });
  it("no account-age requirement: a brand-new account saving 30 days ahead is eligible", () => {
    expect(evaluateOccurrence(s({ birthday_updated_at: la("2027-04-20").toISOString() }), occ, none).eligible).toBe(true);
  });
  it("a correction restarts the 10-day count from the latest change", () => {
    // First saved months ahead, corrected 5 days before → judged on the correction.
    const d = evaluateOccurrence(s({ birthday_updated_at: la("2027-05-15").toISOString() }), occ, none);
    expect(d.eligible).toBe(false);
  });
  it("one reward per year whatever happened to the coupon (cancelled, expired, unused, redeemed)", () => {
    const d = evaluateOccurrence(s(), occ, new Set([2027]));
    expect(d.eligible).toBe(false);
    if (!d.eligible) expect(d.reason).toBe("already_issued");
    // The following year is unaffected.
    expect(evaluateOccurrence(s(), occurrenceIn(2028, 5, 20), new Set([2027])).eligible).toBe(true);
  });
  it("suspension blocks; grandfathering waives the 10-day rule; an admin waiver applies to its year only", () => {
    expect(evaluateOccurrence(s({ birthday_rewards_suspended_at: "2027-01-01T00:00:00Z" }), occ, none).eligible).toBe(false);
    const g = evaluateOccurrence(s({ birthday_updated_at: null, birthday_notice_grandfathered: true }), occ, none);
    expect(g.eligible && g.basis).toBe("grandfathered");
    const late = la("2027-05-18").toISOString();
    const o = evaluateOccurrence(s({ birthday_updated_at: late, birthday_notice_override_year: 2027 }), occ, none);
    expect(o.eligible && o.basis).toBe("admin_override");
    expect(evaluateOccurrence(s({ birthday_updated_at: late, birthday_notice_override_year: 2026 }), occ, none).eligible).toBe(false);
  });
  it("an admin waiver never beats once-per-year or suspension", () => {
    expect(evaluateOccurrence(s({ birthday_notice_override_year: 2027 }), occ, new Set([2027])).eligible).toBe(false);
    expect(evaluateOccurrence(s({ birthday_notice_override_year: 2027, birthday_rewards_suspended_at: "x" }), occ, none).eligible).toBe(false);
  });
  it("Feb 29 birthday in a non-leap year: notice counts to Feb 28", () => {
    const o = occurrenceIn(2027, 2, 29);
    expect(evaluateOccurrence(s({ birth_month: 2, birth_day: 29, birthday_updated_at: la("2027-02-18").toISOString() }), o, none).eligible).toBe(true);
    expect(evaluateOccurrence(s({ birth_month: 2, birth_day: 29, birthday_updated_at: la("2027-02-19").toISOString() }), o, none).eligible).toBe(false);
  });
  it("saved too late this year → eligible next year (the next occurrence is far ahead)", () => {
    const saved = la("2027-05-15").toISOString();
    const st = s({ birthday_updated_at: saved });
    expect(evaluateNext(st, la("2027-05-15"), none)?.eligible).toBe(false);
    expect(isoDate(nextEligibleOccurrence(st, la("2027-05-15"), none)!)).toBe("2028-05-20");
  });
});

// ── When the automatic job issues ───────────────────────────────────────────
describe("automatic issuance timing (7 days before, through the birthday)", () => {
  it("not 8 days before; yes 7 days before and on the day; never after", () => {
    expect(automaticIssueDue(s(), la("2027-05-12"), none)).toBeNull();
    expect(automaticIssueDue(s(), la("2027-05-13", "00:05"), none)?.rewardYear).toBe(2027);
    expect(automaticIssueDue(s(), la("2027-05-20", "23:00"), none)?.rewardYear).toBe(2027);
    expect(automaticIssueDue(s(), la("2027-05-21"), none)).toBeNull();
  });
  it("a missed run catches up on the next day inside the window", () => {
    expect(automaticIssueDue(s(), la("2027-05-16"), none)).not.toBeNull();
  });
  it("retries find the year already issued", () => {
    expect(automaticIssueDue(s(), la("2027-05-14"), new Set([2027]))).toBeNull();
  });
  it("New Year: a Jan 3 birthday is issued on Dec 27 as the next year's reward", () => {
    const st = s({ birth_month: 1, birth_day: 3, birthday_updated_at: la("2026-11-01").toISOString() });
    expect(automaticIssueDue(st, la("2026-12-26"), none)).toBeNull();
    const d = automaticIssueDue(st, la("2026-12-27"), none);
    expect(d?.rewardYear).toBe(2027);
    expect(isoDate(d!.occurrence)).toBe("2027-01-03");
    // A 2026 reward (last January's) does not block the 2027 one.
    expect(automaticIssueDue(st, la("2026-12-27"), new Set([2026]))?.rewardYear).toBe(2027);
  });
  it("Dec 31 birthday: reward year is the birthday's year", () => {
    const st = s({ birth_month: 12, birth_day: 31, birthday_updated_at: la("2027-06-01").toISOString() });
    expect(automaticIssueDue(st, la("2027-12-28"), none)?.rewardYear).toBe(2027);
  });
});

describe("admin target occurrence", () => {
  it("a birthday within the last 30 days with no reward → this year's", () => {
    expect(isoDate(adminTargetOccurrence(5, 20, la("2027-05-25"), none))).toBe("2027-05-20");
  });
  it("already rewarded this year, or long past → next year's", () => {
    expect(isoDate(adminTargetOccurrence(5, 20, la("2027-05-25"), new Set([2027])))).toBe("2028-05-20");
    expect(isoDate(adminTargetOccurrence(5, 20, la("2027-08-01"), none))).toBe("2028-05-20");
  });
});

describe("coupon code", () => {
  it("BDAY- plus six unambiguous characters", () => {
    const code = birthdayCouponCode((n) => new Uint8Array(n).map((_, i) => i * 37));
    expect(code).toMatch(/^BDAY-[A-HJKMNP-Z2-9]{6}$/);
  });
});

// ── Customer route ──────────────────────────────────────────────────────────
describe("PUT /api/account/birthday", () => {
  const route = () => import("@/app/api/account/birthday/route");
  beforeEach(() => { session = { customer: { id: CUST, email: "x@example.test" } }; });

  it("cannot remove a birthday", async () => {
    const res = await (await route()).PUT(req("/api/account/birthday", "PUT", { clear: true }));
    expect(res.status).toBe(409);
    expect(rpcCalls).toHaveLength(0);
  });
  it("rejects a year and invalid dates before reaching the database", async () => {
    for (const body of [{ month: 2, day: 30 }, { month: 13, day: 1 }, { month: 5, day: 1, year: 1990 }]) {
      expect((await (await route()).PUT(req("/api/account/birthday", "PUT", body))).status).toBe(400);
    }
    expect(rpcCalls).toHaveLength(0);
  });
  it("saves through the locked database function, for the signed-in customer only", async () => {
    rpcResult = () => ({ data: { outcome: "added" }, error: null });
    const res = await (await route()).PUT(req("/api/account/birthday", "PUT", { month: 5, day: 20, customer_id: "someone-else" }));
    expect(res.status).toBe(200);
    expect(rpcCalls[0]).toEqual({ fn: "customer_save_birthday", args: { p_customer: CUST, p_month: 5, p_day: 20 } });
  });
  it("a locked birthday answers with the customer-facing message, nothing technical", async () => {
    rpcResult = () => ({ data: { outcome: "locked" }, error: null });
    const res = await (await route()).PUT(req("/api/account/birthday", "PUT", { month: 6, day: 1 }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("Your birthday is saved to personalize your rewards. Please contact us if you need to update this information.");
  });
  it("fails closed (503) when migration_158 is missing — no unprotected fallback", async () => {
    rpcResult = () => ({ data: null, error: { code: "PGRST202", message: "function not found" } });
    expect((await (await route()).PUT(req("/api/account/birthday", "PUT", { month: 6, day: 1 }))).status).toBe(503);
  });
  it("signed out → refused", async () => {
    session = null;
    const res = await (await route()).PUT(req("/api/account/birthday", "PUT", { month: 6, day: 1 }));
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(rpcCalls).toHaveLength(0);
  });
});

// ── Admin route ─────────────────────────────────────────────────────────────
describe("POST /api/admin/customers/[id]/birthday", () => {
  const call = async (body: unknown, origin?: string) =>
    (await import("@/app/api/admin/customers/[id]/birthday/route")).POST(req(`/api/admin/customers/${CUST}/birthday`, "POST", body, origin), { params: Promise.resolve({ id: CUST }) });

  it("admin only", async () => {
    expect((await call({ action: "lock", reason: "checked" })).status).toBe(401);
    staff = { type: "partner" };
    expect((await call({ action: "lock", reason: "checked" })).status).toBe(401);
    expect(rpcCalls).toHaveLength(0);
  });
  it("same-origin only", async () => {
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call({ action: "lock", reason: "checked" }, "https://evil.test")).status).toBe(403);
  });
  it("requires a reason and a known action", async () => {
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call({ action: "lock" })).status).toBe(400);
    expect((await call({ action: "lock", reason: " " })).status).toBe(400);
    expect((await call({ action: "delete", reason: "because" })).status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
  });
  it("records the admin identity and reason through the audited function", async () => {
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call({ action: "correct", reason: "customer emailed ID", month: 7, day: 4 })).status).toBe(200);
    expect(rpcCalls[0].fn).toBe("admin_birthday_action");
    expect(rpcCalls[0].args).toMatchObject({ p_customer: CUST, p_action: "correct", p_reason: "customer emailed ID", p_actor: "admin:abcdef12", p_month: 7, p_day: 4 });
  });
  it("validates a corrected date", async () => {
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call({ action: "correct", reason: "fix", month: 2, day: 30 })).status).toBe(400);
  });
});

// ── Migration (structure; behaviour is tested against a local database) ────
describe("migration_158", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migration_158.sql"), "utf8");
  it("enforces one reward per customer and per email fingerprint per year in the database", () => {
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS customer_birthday_rewards_customer_year ON public\.customer_birthday_rewards \(customer_id, reward_year\)/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS customer_birthday_rewards_email_year\s+ON public\.customer_birthday_rewards \(email_hash, reward_year\)/);
  });
  it("keeps the ledger when the customer or coupon is deleted", () => {
    expect(sql).toMatch(/customer_id\s+uuid\s+REFERENCES public\.customers \(id\) ON DELETE SET NULL/);
    expect(sql).toMatch(/coupon_id\s+uuid\s+REFERENCES public\.coupon_campaigns \(id\) ON DELETE SET NULL/);
  });
  it("functions are service-role only and lock the settings row", () => {
    for (const f of ["customer_save_birthday", "admin_birthday_action", "issue_birthday_reward"]) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${f}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`));
    }
    expect(sql.match(/FOR UPDATE;/g)?.length).toBeGreaterThanOrEqual(3);
  });
  it("is non-destructive: no DROP TABLE, no DELETE, no birthday overwrite in the backfill", () => {
    expect(sql).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/i);
    const backfill = sql.slice(sql.indexOf("-- ── 5. Backfill"));
    expect(backfill).not.toMatch(/SET\s+birth_month|birth_day\s*=/);
  });
  it("the customer function has no path that clears a birthday", () => {
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.customer_save_birthday(");
    const body = sql.slice(start, sql.indexOf("\n$$;", start));
    expect(body).not.toMatch(/birth_month\s*=\s*NULL/i);
    expect(body).toContain("birthday_required");
  });
  it("the window is measured from the first save and never extended by an edit", () => {
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.customer_save_birthday(");
    const body = sql.slice(start, sql.indexOf("\n$$;", start));
    expect(body).toContain("s.birthday_first_provided_at + interval '24 hours'");
    // birthday_first_provided_at is only ever set on the very first save.
    expect(body.match(/birthday_first_provided_at = v_now/g)?.length).toBe(1);
  });
});
