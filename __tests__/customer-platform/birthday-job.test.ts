import { describe, it, expect, vi, beforeEach } from "vitest";

// In-memory stand-in for the tables the job reads, with issue_birthday_reward
// enforcing one reward per customer per year like the database does.
type Row = Record<string, unknown>;
const db: { settings: Row[]; ledger: Row[]; coupons: Row[]; audit: Row[]; failFor: Set<string>; queries: string[]; rpcs: string[]; clock: string; purpose: string } =
  { settings: [], ledger: [], coupons: [], audit: [], failFor: new Set(), queries: [], rpcs: [], clock: "", purpose: "birthday" };

function table(name: string) {
  const ops: [string, unknown[]][] = [];
  let mode: "select" | "update" = "select";
  let patch: Row = {};
  const run = (): { data: unknown; error: unknown } => {
    let rows: Row[] = name === "customer_settings" ? db.settings : name === "customer_birthday_rewards" ? db.ledger : name === "coupon_campaigns" ? db.coupons
      : name === "audit_logs" ? db.audit
      : name === "birthday_reward_settings" ? [{ id: 1, discount_type: "fixed", discount_value: 20, minimum_order_amount: 100, issue_lead_days: 7, valid_days: 30, updated_at: null, updated_by: null }] : [];
    let limit = Infinity;
    for (const [op, a] of ops) {
      if (op === "eq") rows = rows.filter((r) => r[a[0] as string] === a[1]);
      if (op === "in") rows = rows.filter((r) => (a[1] as unknown[]).includes(r[a[0] as string]));
      if (op === "is") rows = rows.filter((r) => (r[a[0] as string] ?? null) === a[1]);
      if (op === "not") rows = rows.filter((r) => r[a[0] as string] != null);
      if (op === "gt") rows = rows.filter((r) => String(r[a[0] as string]) > String(a[1]));
      if (op === "order") rows = [...rows].sort((x, y) => (String(x[a[0] as string]) < String(y[a[0] as string]) ? -1 : 1));
      if (op === "limit") limit = a[0] as number;
    }
    if (name === "customer_settings" && mode === "select") db.queries.push(ops.filter(([o]) => o === "gt" || o === "order" || o === "limit").map(([o, a]) => `${o}:${o === "gt" ? a[1] : a[0]}`).join(","));
    if (mode === "update") { for (const r of rows) Object.assign(r, patch); return { data: rows, error: null }; }
    return { data: rows.slice(0, limit), error: null };
  };
  const b: Record<string, unknown> = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === "then") return (res: (v: unknown) => unknown) => Promise.resolve(run()).then(res);
      if (prop === "maybeSingle") return () => { const r = run(); return Promise.resolve({ data: (r.data as Row[])[0] ?? null, error: null }); };
      if (prop === "update") return (p: Row) => { mode = "update"; patch = p; return b; };
      if (prop === "insert") return (row: Row) => { if (name === "audit_logs") db.audit.push({ ...row, created_at: db.clock }); return b; };
      if (prop === "select") return () => b;
      return (...a: unknown[]) => { ops.push([prop, a]); return b; };
    },
  });
  return b;
}

let codeSeq = 0;
vi.mock("@/lib/supabase-admin", () => ({
  supabaseAdmin: {
    from: (t: string) => table(t),
    rpc: async (fn: string, a: Record<string, unknown>) => {
      db.rpcs.push(fn);
      if (fn === "reconcile_birthday_reward_identities") return { data: 0, error: null };
      if (fn !== "issue_birthday_reward") return { data: null, error: { code: "X" } };
      const customer = a.p_customer as string;
      if (db.failFor.has(customer)) return { data: null, error: { code: "57014", message: "statement timeout" } };
      const existing = db.ledger.find((r) => r.customer_id === customer && r.reward_year === a.p_year);
      if (existing) return { data: { outcome: "exists", reward_id: existing.id, coupon_id: existing.coupon_id }, error: null };
      // Like production: the database stamps starts_at with its own now(), a moment
      // after the app read its clock for this request.
      const coupon = { id: `cp-${++codeSeq}`, email_sent_at: null, coupon_purpose: db.purpose, starts_at: new Date((db.clock ? Date.parse(db.clock) : Date.now()) + 400).toISOString() };
      db.coupons.push(coupon);
      const reward = { id: `rw-${codeSeq}`, customer_id: customer, reward_year: a.p_year, coupon_id: coupon.id, notified_at: null, occurrence_date: a.p_occurrence, issued_by: a.p_actor };
      db.ledger.push(reward);
      return { data: { outcome: "issued", reward_id: reward.id, coupon_id: coupon.id }, error: null };
    },
  },
}));
const sent: string[] = [];
vi.mock("@/lib/coupon-lifecycle", () => ({
  // Like the real sender: a coupon whose start is still ahead of `now` is "scheduled" and refused.
  sendCouponEmail: async (id: string, _type: string, opts?: { now?: Date }) => {
    const c = db.coupons.find((x) => x.id === id);
    if (c?.starts_at && opts?.now && opts.now.getTime() < Date.parse(String(c.starts_at))) return { ok: false, status: 409, error: "scheduled" };
    sent.push(id); if (c) c.email_sent_at = "now"; return { ok: true, sentAt: "now" };
  },
  getRedemptionCounts: async () => ({}),
}));

import { runBirthdayRewardJob, adminIssueBirthdayReward, BIRTHDAY_JOB_RUN_ACTION } from "@/lib/customer-platform/birthday-rewards-server";

/** Runs the job with the mock database's clock set to the same moment. */
function job(now: Date, opts?: Parameters<typeof runBirthdayRewardJob>[1]) { db.clock = now.toISOString(); return runBirthdayRewardJob(now, opts); }

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function seed(n: number, day = 20) {
  db.settings = [];
  // Inserted in scrambled order: the job must still process in customer_id order.
  for (let i = n; i >= 1; i--) {
    db.settings.push({
      customer_id: id(i), birth_month: 5, birth_day: day, birthday_first_provided_at: "2027-01-01T20:00:00Z", birthday_updated_at: "2027-01-01T20:00:00Z",
      birthday_change_count: 0, birthday_locked_at: "2027-01-02T20:00:00Z", birthday_lock_reason: "correction_window", birthday_notice_grandfathered: false,
      birthday_rewards_suspended_at: null, birthday_rewards_suspended_reason: null, birthday_notice_override_year: null, notify_birthday: i % 2 === 0,
    });
  }
}
const at = (iso: string) => new Date(`${iso}T17:00:00Z`); // 10:00 PDT

beforeEach(() => { db.ledger = []; db.coupons = []; db.audit = []; db.failFor = new Set(); db.queries = []; db.rpcs = []; sent.length = 0; codeSeq = 0; db.purpose = "birthday"; });

describe("runBirthdayRewardJob — bounded, paginated, idempotent", () => {
  it("processes every eligible customer past any single page size, in customer_id order", async () => {
    seed(2_345);
    const r = await job(at("2027-05-13"), { pageSize: 500 });
    expect(r.issued).toBe(2_345);
    expect(r.pages).toBe(5);
    expect(r.incomplete).toBe(false);
    expect(new Set(db.ledger.map((l) => l.customer_id)).size).toBe(2_345);
    // keyset pages: first without a cursor, then strictly after the last id seen
    expect(db.queries[0]).toBe("order:customer_id,limit:500");
    expect(db.queries[1]).toBe(`order:customer_id,limit:500,gt:${id(500)}`);
    expect(db.ledger.slice(0, 3).map((l) => l.customer_id)).toEqual([id(1), id(2), id(3)]);
    expect(sent.length).toBe(Math.floor(2_345 / 2)); // email only with consent
  });

  it("one failing customer does not stop the others", async () => {
    seed(1_000);
    db.failFor = new Set([id(3), id(777)]);
    const r = await job(at("2027-05-13"), { pageSize: 250 });
    expect(r.issued).toBe(998);
    expect(r.failed).toBe(2);
    expect(r.incomplete).toBe(false);
  });

  it("a re-run issues nothing new, and the failed customers succeed next time", async () => {
    seed(600);
    db.failFor = new Set([id(10)]);
    await job(at("2027-05-13"), { pageSize: 200 });
    db.failFor = new Set();
    const again = await job(at("2027-05-13"), { pageSize: 200 });
    expect(again.issued).toBe(1);
    expect(db.ledger.length).toBe(600);
    expect(db.coupons.length).toBe(600);
    const third = await job(at("2027-05-14"), { pageSize: 200 });
    expect(third.issued).toBe(0);
    expect(db.coupons.length).toBe(600);
  });

  it("recovers after missed runs without duplicates, up to the birthday itself", async () => {
    seed(50);
    expect((await job(at("2027-05-12"))).issued).toBe(0);    // 8 days before: not yet
    expect((await job(at("2027-05-19"))).issued).toBe(50);   // job missed 5/13–5/18
    expect((await job(at("2027-05-20"))).issued).toBe(0);
    expect((await job(at("2027-05-21"))).issued).toBe(0);    // after the birthday: nothing
    expect(db.coupons.length).toBe(50);
  });

  it("a failed email is retried on a later run without a new coupon", async () => {
    seed(4);
    await job(at("2027-05-13"));
    const before = sent.length;
    db.coupons.forEach((c) => (c.email_sent_at = null));
    db.ledger.forEach((l) => (l.notified_at = null));
    const r = await job(at("2027-05-14"));
    expect(r.issued).toBe(0);
    expect(r.reconciled).toBe(2); // the two who consented
    expect(sent.length).toBe(before + 2);
    expect(db.coupons.length).toBe(4);
  });

  it("stops cleanly at the time budget, reports it, and the next run finishes the rest", async () => {
    seed(900);
    const first = await job(at("2027-05-13"), { pageSize: 300, deadlineMs: Date.now() - 1 });
    expect(first.incomplete).toBe(true);
    expect(first.issued).toBe(0);
    const second = await job(at("2027-05-13"), { pageSize: 300 });
    expect(second.issued).toBe(900);
    expect(second.incomplete).toBe(false);
  });
});

describe("runBirthdayRewardJob — catch-up after missed runs", () => {
  it("issues an eligible birthday that every run in its window missed, once", async () => {
    seed(30);                                                     // birthday May 20, issue window May 13–20
    await job(at("2027-05-01"));                                  // job running before the window
    const late = await job(at("2027-05-26"));                     // outage May 2–25
    expect(late.issued).toBe(30);
    expect(late.recovered).toBe(30);
    expect(db.ledger.every((l) => l.issued_by === "cron:birthday-rewards:catch-up" && l.reward_year === 2027)).toBe(true);
    expect((await job(at("2027-05-27"))).issued).toBe(0);
    expect(db.coupons.length).toBe(30);
  });

  it("never back-fills birthdays from before the job's first recorded run", async () => {
    seed(10);
    const first = await job(at("2027-05-26"));                    // first run ever, birthday already passed
    expect(first.issued).toBe(0);
    expect((await job(at("2027-05-27"))).issued).toBe(0);         // window opened before the first run
    expect(db.ledger.length).toBe(0);
  });

  it("stops catching up after the late-issue limit", async () => {
    seed(5);
    await job(at("2027-05-01"));
    expect((await job(at("2027-06-20"))).issued).toBe(0);         // 31 days after the birthday
    expect((await job(at("2027-06-19"))).issued).toBe(5);         // 30 days after: still caught up
  });

  it("re-links email identities first and records every run", async () => {
    seed(3);
    await job(at("2027-05-13"));
    expect(db.rpcs[0]).toBe("reconcile_birthday_reward_identities");
    const runs = db.audit.filter((a) => a.action === BIRTHDAY_JOB_RUN_ACTION);
    expect(runs.length).toBe(1);
    expect((runs[0].new_value as { issued: number }).issued).toBe(3);
  });
});

describe("birthday email right after issuance", () => {
  it("admin Issue now emails the coupon even though the database stamps its start after the request began", async () => {
    seed(1);
    db.settings[0].notify_birthday = true;
    const now = at("2027-03-01");
    db.clock = now.toISOString();
    const r = await adminIssueBirthdayReward(id(1), "admin:test", now);
    expect(r.outcome).toBe("issued");
    expect(sent).toEqual([r.couponId]);
    expect(db.ledger[0].notified_at).toBe("now");
  });

  it("the automatic job emails on the day it issues, not a run later", async () => {
    seed(2);
    const r = await job(at("2027-05-13"));
    expect(r.issued).toBe(2);
    expect(r.notified).toBe(1); // the one who consented
    expect(r.failed).toBe(0);
  });

  it("a coupon that genuinely starts later is still not emailed early", async () => {
    seed(2);
    db.settings.forEach((s) => (s.notify_birthday = true));
    const now = at("2027-03-01");
    db.clock = new Date(now.getTime() + 60 * 60 * 1000).toISOString(); // starts an hour after now
    const r = await adminIssueBirthdayReward(id(1), "admin:test", now);
    expect(r.outcome).toBe("issued");
    expect(sent).toEqual([]);
    expect(db.ledger[0].notified_at).toBeNull();
  });

  it("the tolerance applies only to birthday coupons: any other coupon starting moments later is not sent early", async () => {
    seed(1);
    db.settings[0].notify_birthday = true;
    db.purpose = "thank_you";
    const now = at("2027-03-01");
    db.clock = now.toISOString();
    const r = await adminIssueBirthdayReward(id(1), "admin:test", now);
    expect(r.outcome).toBe("issued");
    expect(sent).toEqual([]);
  });
});
