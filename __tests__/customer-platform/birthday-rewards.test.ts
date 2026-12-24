import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_REWARD_SETTINGS, MAX_LEAD_DAYS, describeRewardTerms, parseRewardSettings,
  NOTICE_DAYS, adminTargetOccurrence, automaticIssueDue, birthdayCouponCode, birthdayLockState, businessDate,
  evaluateNext, evaluateOccurrence, isoDate, nextEligibleOccurrence, nextOccurrence, noticeDays, occurrenceIn,
  type BirthdayRewardInput,
} from "@/lib/customer-platform/birthday-rewards";
import { testDeploymentAllows } from "@/lib/test-environment";
import { TEST_DEPLOYMENT_CALLABLE_FUNCTIONS, TEST_DEPLOYMENT_WRITABLE_TABLES, TEST_DEPLOYMENT_WRITE_REFUSED, guardTestDeploymentWrites } from "@/lib/supabase-write-guard";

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

// ── Scenarios A–F (original specification) ─────────────────────────────────
describe("specification scenarios A–F", () => {
  const birthday = { birth_month: 6, birth_day: 20 };
  const occ = occurrenceIn(2027, 6, 20);
  const savedDaysBefore = (n: number) => la(isoDate({ year: 2027, month: 6, day: 20 - n }), "15:00").toISOString();

  it("A. registered 15 days in advance → eligible", () => {
    const d = evaluateOccurrence(s({ ...birthday, birthday_updated_at: savedDaysBefore(15) }), occ, none);
    expect(d.eligible).toBe(true);
  });
  it("B. registered exactly 10 days in advance → eligible", () => {
    const d = evaluateOccurrence(s({ ...birthday, birthday_updated_at: savedDaysBefore(10) }), occ, none);
    expect(d.eligible).toBe(true);
  });
  it("C. registered 5 days in advance → not automatically eligible (an admin waiver can allow it)", () => {
    const st = s({ ...birthday, birthday_updated_at: savedDaysBefore(5) });
    const d = evaluateOccurrence(st, occ, none);
    expect(d.eligible).toBe(false);
    if (!d.eligible) expect(d.reason).toBe("registered_too_late");
    expect(automaticIssueDue(st, la("2027-06-16"), none)).toBeNull();
    expect(evaluateOccurrence({ ...st, birthday_notice_override_year: 2027 }, occ, none).eligible).toBe(true);
  });
  it("D. changing the birthday after a reward was issued → locked", () => {
    const first = la("2027-06-01", "10:00");
    // Even inside the 24h window, an issued reward locks it.
    const st = birthdayLockState({ ...birthday, birthday_first_provided_at: first.toISOString(), birthday_locked_at: null }, new Date(first.getTime() + 3600_000), true);
    expect(st.status).toBe("locked");
    // (database: supabase/tests/migration_158_test.sql "no edit after issuance")
  });
  it("E. admin corrects the birthday after a reward was issued → no additional reward that year", () => {
    // The correction resets the notice count and changes the date, but the year stays issued.
    const corrected = s({ birth_month: 6, birth_day: 25, birthday_updated_at: la("2027-06-21").toISOString() });
    const d = evaluateOccurrence(corrected, occurrenceIn(2027, 6, 25), new Set([2027]));
    expect(d.eligible).toBe(false);
    if (!d.eligible) expect(d.reason).toBe("already_issued");
    expect(automaticIssueDue(corrected, la("2027-06-22"), new Set([2027]))).toBeNull();
    // (database: migration_158_test.sql "correction keeps issuance history")
  });
  it("F. correcting within 24 hours recalculates eligibility but does not extend the window", () => {
    const first = la("2027-06-08", "09:00");                   // 12 days ahead: eligible
    const corrected = new Date(first.getTime() + 20 * 3600_000); // 2027-06-09 05:00 → still 11 days ahead
    expect(evaluateOccurrence(s({ ...birthday, birthday_updated_at: first.toISOString() }), occ, none).eligible).toBe(true);
    // Correcting the date to 6/18: now judged from the correction → 9 days ahead → not eligible.
    const toEarlier = evaluateOccurrence(s({ birth_month: 6, birth_day: 18, birthday_updated_at: corrected.toISOString() }), occurrenceIn(2027, 6, 18), none);
    expect(toEarlier.eligible).toBe(false);
    // The window still ends 24h after the FIRST save, not the correction.
    const lock = birthdayLockState({ birth_month: 6, birth_day: 18, birthday_first_provided_at: first.toISOString(), birthday_locked_at: null }, corrected, false);
    expect(lock.status).toBe("open");
    if (lock.status === "open") expect(lock.windowEndsAt).toBe(new Date(first.getTime() + 24 * 3600_000).toISOString());
    expect(birthdayLockState({ birth_month: 6, birth_day: 18, birthday_first_provided_at: first.toISOString(), birthday_locked_at: null }, new Date(first.getTime() + 24 * 3600_000), false).status).toBe("locked");
  });
});

// ── Reward settings ─────────────────────────────────────────────────────────
describe("birthday reward settings", () => {
  const ok = { ...DEFAULT_REWARD_SETTINGS, reason: "initial setup" };
  it("defaults: $20 fixed, $100 minimum merchandise, 7 days before, 30 days", () => {
    expect(DEFAULT_REWARD_SETTINGS).toEqual({ discount_type: "fixed", discount_value: 20, minimum_order_amount: 100, issue_lead_days: 7, valid_days: 30 });
    expect(parseRewardSettings(ok).ok).toBe(true);
    expect(describeRewardTerms(DEFAULT_REWARD_SETTINGS)).toBe("$20 off merchandise of $100 or more · valid 30 days");
    expect(describeRewardTerms({ discount_type: "percent", discount_value: 15, minimum_order_amount: null, valid_days: 30 })).toBe("15% off merchandise · valid 30 days");
  });
  it("issue timing must stay under the 10-day registration rule", () => {
    expect(MAX_LEAD_DAYS).toBe(8);
    expect(parseRewardSettings({ ...ok, issue_lead_days: 10 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, issue_lead_days: 9 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, issue_lead_days: 0 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, issue_lead_days: 8 }).ok).toBe(true);
  });
  it("rejects nonsense amounts and keeps the coupon valid through the birthday", () => {
    expect(parseRewardSettings({ ...ok, discount_type: "percent", discount_value: 101 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, discount_value: 0 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, discount_value: 150, minimum_order_amount: 100 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, discount_type: "tiered" }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, valid_days: 7, issue_lead_days: 7 }).ok).toBe(false);
    expect(parseRewardSettings({ ...ok, reason: "" }).ok).toBe(false);
    const none = parseRewardSettings({ ...ok, minimum_order_amount: "" });
    expect(none.ok && none.value.minimum_order_amount).toBeNull();
  });
  it("the configured lead decides when the automatic job issues", () => {
    expect(automaticIssueDue(s(), la("2027-05-14"), new Set(), 3)).toBeNull();
    expect(automaticIssueDue(s(), la("2027-05-17"), new Set(), 3)?.rewardYear).toBe(2027);
    expect(automaticIssueDue(s(), la("2027-05-12"), new Set(), 8)?.rewardYear).toBe(2027);
  });
  it("with any allowed lead, a birthday saved in time is already past its 24h window when issuance starts", () => {
    for (let lead = 1; lead <= MAX_LEAD_DAYS; lead++) {
      const occD = occurrenceIn(2027, 5, 20);
      const latestEligibleSave = la(isoDate({ year: 2027, month: 5, day: 20 - NOTICE_DAYS }), "23:59");
      const issueStart = la(isoDate({ year: 2027, month: 5, day: 20 - lead }), "00:00");
      expect(evaluateOccurrence(s({ birthday_updated_at: latestEligibleSave.toISOString() }), occD, none).eligible).toBe(true);
      expect(issueStart.getTime() - latestEligibleSave.getTime()).toBeGreaterThan(24 * 3600_000);
    }
  });
});

describe("POST /api/admin/birthday-reward-settings", () => {
  const call = async (body: unknown, origin?: string) =>
    (await import("@/app/api/admin/birthday-reward-settings/route")).POST(req("/api/admin/birthday-reward-settings", "POST", body, origin));
  const body = { ...DEFAULT_REWARD_SETTINGS, reason: "initial setup" };
  it("admin only, same-origin only, validated", async () => {
    expect((await call(body)).status).toBe(401);
    staff = { type: "partner" };
    expect((await call(body)).status).toBe(401);
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call(body, "https://evil.test")).status).toBe(403);
    expect((await call({ ...body, issue_lead_days: 12 })).status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
  });
  it("saves through the audited database function with the admin identity", async () => {
    staff = { type: "admin", sessionId: "abcdef1234" };
    expect((await call(body)).status).toBe(200);
    expect(rpcCalls[0]).toEqual({ fn: "admin_update_birthday_reward_settings", args: {
      p_discount_type: "fixed", p_discount_value: 20, p_minimum: 100, p_lead_days: 7, p_valid_days: 30, p_reason: "initial setup", p_actor: "admin:abcdef12" } });
  });
});

// ── Preview (shares the production database) ───────────────────────────────
describe("Preview isolation", () => {
  it("refuses the birthday cron, admin birthday actions and settings changes before any route code runs", () => {
    expect(testDeploymentAllows("GET", "/api/cron/send-scheduled-coupons")).toBe(false);
    expect(testDeploymentAllows("POST", `/api/admin/customers/${CUST}/birthday`)).toBe(false);
    expect(testDeploymentAllows("POST", "/api/admin/birthday-reward-settings")).toBe(false);
    // Customers' own birthday save is allowed; only a test account can hold a session there (session.ts).
    expect(testDeploymentAllows("PUT", "/api/account/birthday")).toBe(true);
  });
  it("the database client cannot issue, run admin actions, change settings or write coupons", async () => {
    const reached: string[] = [];
    const builder = () => new Proxy({}, { get: (_t, m: string) => (...a: unknown[]) => { reached.push(m); void a; return Promise.resolve({ data: null, error: null }); } });
    const fake = { from: (t: string) => { reached.push(`from:${t}`); return builder(); }, rpc: (fn: string) => { reached.push(`rpc:${fn}`); return Promise.resolve({ data: null, error: null }); } };
    const guarded = guardTestDeploymentWrites(fake) as typeof fake;
    for (const fn of ["issue_birthday_reward", "admin_birthday_action", "admin_update_birthday_reward_settings", "reconcile_birthday_reward_identities"]) {
      expect(TEST_DEPLOYMENT_CALLABLE_FUNCTIONS.has(fn)).toBe(false);
      const r = (await guarded.rpc(fn)) as unknown as { error: { code: string } };
      expect(r.error.code).toBe(TEST_DEPLOYMENT_WRITE_REFUSED);
    }
    for (const t of ["coupon_campaigns", "customer_birthday_rewards", "customer_birthday_reward_identities", "birthday_reward_settings"]) {
      expect(TEST_DEPLOYMENT_WRITABLE_TABLES.has(t)).toBe(false);
      const b = guarded.from(t) as unknown as { insert: () => Promise<{ error: { code: string } }>; update: () => Promise<{ error: { code: string } }> };
      expect((await b.insert()).error.code).toBe(TEST_DEPLOYMENT_WRITE_REFUSED);
      expect((await b.update()).error.code).toBe(TEST_DEPLOYMENT_WRITE_REFUSED);
    }
    expect(reached.filter((x) => x.startsWith("rpc:") || ["insert", "update"].includes(x))).toEqual([]);
  });
  it("birthday emails use the guarded sender (Preview mails test recipients only)", () => {
    const src = readFileSync(join(process.cwd(), "lib/discount-emails.ts"), "utf8");
    expect(src).toMatch(/createResend\(key\)/);
    expect(src).not.toMatch(/new Resend\(/);
  });
});

// ── Migration 159 (shape; behaviour in supabase/tests/migration_159_test.sql) ─
describe("migration_159", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migration_159.sql"), "utf8");
  it("lead days are capped below the 10-day rule in the database too", () => {
    expect(sql).toMatch(/issue_lead_days\s+smallint\s+NOT NULL DEFAULT 7 CHECK \(issue_lead_days BETWEEN 1 AND 8\)/);
  });
  it("defaults match the approved terms", () => {
    expect(sql).toMatch(/discount_type\s+text\s+NOT NULL DEFAULT 'fixed'/);
    expect(sql).toMatch(/discount_value\s+numeric\s+NOT NULL DEFAULT 20/);
    expect(sql).toMatch(/minimum_order_amount numeric\s+DEFAULT 100/);
    expect(sql).toMatch(/valid_days\s+smallint\s+NOT NULL DEFAULT 30/);
  });
  it("issuance always creates single-use, owner-only coupons", () => {
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.issue_birthday_reward(");
    const body = sql.slice(start, sql.indexOf("\n$$;", start));
    expect(body).toMatch(/cfg\.minimum_order_amount, 1, 1,/);
    expect(body).toContain("lower(btrim(c.customer_email)), p_customer, 'birthday'");
  });
  it("the key never leaves the database and the triggers cannot block a write", () => {
    expect(sql).toContain("REVOKE ALL ON SCHEMA birthday_private FROM PUBLIC, anon, authenticated, service_role;");
    // link function and both triggers: record the failure, then only warn
    expect(sql.match(/EXCEPTION WHEN OTHERS THEN\s+PERFORM birthday_private\.log_link_failure\([^)]*\);\s+RAISE WARNING/g)?.length).toBe(3);
    // the failure logger itself never raises
    expect(sql).toMatch(/log_link_failure[\s\S]*?EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING 'birthday identity failure not recorded/);
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.reconcile_birthday_reward_identities(smallint) TO service_role;");
  });
  it("is non-destructive", () => {
    expect(sql).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/i);
    expect(sql.match(/DROP FUNCTION/g)?.length).toBe(1);
  });
});

describe("percentage birthday rewards", () => {
  it("are accepted by the settings rules and shown as a percentage in the email", async () => {
    const parsed = parseRewardSettings({ discount_type: "percent", discount_value: 15, minimum_order_amount: 100, issue_lead_days: 7, valid_days: 30, reason: "Spring test" });
    expect(parsed.ok).toBe(true);
    const { buildCustomerCouponHtml } = await import("@/lib/discount-emails");
    const html = buildCustomerCouponHtml({ couponCode: "BDAY-TEST01", purpose: "birthday", discountLabel: "15% off", expiresAt: new Date("2027-06-01T00:00:00Z"), minimumOrderUsd: 100 });
    expect(html).toContain("15% off");
    expect(html).toContain("$100 or more");
    expect(html).not.toContain("almost here");
  });
});
