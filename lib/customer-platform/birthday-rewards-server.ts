/**
 * Birthday rewards — SERVER-ONLY. Rules live in ./birthday-rewards.ts; the
 * database (migration_158) enforces the lock and the once-per-year rule under
 * row locks, so concurrent requests and job retries cannot double-issue.
 */
import { randomBytes } from "node:crypto";
import { supabaseAdmin } from "../supabase-admin";
import { getRedemptionCounts, sendCouponEmail } from "../coupon-lifecycle";
import { getCouponEffectiveStatus } from "../coupon-status";
import {
  BIRTHDAY_REWARD_USD, ISSUE_LEAD_DAYS, REWARD_VALID_DAYS,
  adminTargetOccurrence, automaticIssueDue, birthdayCouponCode, birthdayLockState, businessDate, dayNumber,
  evaluateNext, evaluateOccurrence, fromDayNumber, isoDate, nextEligibleOccurrence,
  type BirthdayLockState, type BirthdayRewardDecision, type BirthdayRewardInput, type CalendarDate,
} from "./birthday-rewards";

const BIRTHDAY_COLUMNS =
  "customer_id, birth_month, birth_day, birthday_first_provided_at, birthday_updated_at, birthday_change_count, birthday_locked_at, birthday_lock_reason, " +
  "birthday_notice_grandfathered, birthday_rewards_suspended_at, birthday_rewards_suspended_reason, birthday_notice_override_year, notify_birthday";

export type BirthdaySettings = BirthdayRewardInput & {
  customer_id: string;
  birthday_first_provided_at: string | null;
  birthday_change_count: number;
  birthday_locked_at: string | null;
  birthday_lock_reason: string | null;
  birthday_rewards_suspended_reason: string | null;
  notify_birthday: boolean;
};

export type BirthdayRewardRow = {
  id: string;
  reward_year: number;
  birth_month: number;
  birth_day: number;
  occurrence_date: string;
  coupon_id: string | null;
  source: string;
  basis: string;
  issued_by: string;
  issued_at: string;
  notified_at: string | null;
};

/** Thrown when migration_158 is not applied yet: callers answer 503, never fall back to unprotected edits. */
export class BirthdayRulesUnavailable extends Error {
  constructor() { super("birthday_rules_unavailable"); }
}

const isMissingSchema = (e: { code?: string } | null) => !!e && ["42703", "42P01", "PGRST202", "PGRST204", "PGRST205"].includes(e.code ?? "");

async function loadSettings(customerId: string): Promise<BirthdaySettings | null> {
  const { data, error } = await supabaseAdmin.from("customer_settings").select(BIRTHDAY_COLUMNS).eq("customer_id", customerId).maybeSingle();
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (error) throw new Error("birthday_read_failed");
  return (data as unknown as BirthdaySettings | null) ?? null;
}

async function loadRewards(customerId: string): Promise<BirthdayRewardRow[]> {
  const { data, error } = await supabaseAdmin
    .from("customer_birthday_rewards")
    .select("id, reward_year, birth_month, birth_day, occurrence_date, coupon_id, source, basis, issued_by, issued_at, notified_at")
    .eq("customer_id", customerId)
    .order("reward_year", { ascending: false });
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (error) throw new Error("birthday_rewards_read_failed");
  return (data ?? []) as BirthdayRewardRow[];
}

// ── Customer ────────────────────────────────────────────────────────────────

export type CustomerBirthdayView = {
  month: number | null;
  day: number | null;
  lock: BirthdayLockState;
  /** Saved too close to this year's birthday: it counts from next year. */
  startsNextYear: boolean;
};

export async function getCustomerBirthdayView(customerId: string, now = new Date()): Promise<CustomerBirthdayView> {
  const [s, rewards] = await Promise.all([loadSettings(customerId), loadRewards(customerId)]);
  const lock = birthdayLockState(
    { birth_month: s?.birth_month ?? null, birth_day: s?.birth_day ?? null, birthday_first_provided_at: s?.birthday_first_provided_at ?? null, birthday_locked_at: s?.birthday_locked_at ?? null },
    now,
    rewards.length > 0,
  );
  const next = s ? evaluateNext(s, now, new Set(rewards.map((r) => r.reward_year))) : null;
  return {
    month: s?.birth_month ?? null,
    day: s?.birth_day ?? null,
    lock,
    startsNextYear: !!next && !next.eligible && next.reason === "registered_too_late",
  };
}

export type CustomerBirthdaySaveOutcome = "added" | "changed" | "noop" | "locked";

/** A customer's own save. The 24-hour window and the lock are enforced in the database. */
export async function saveCustomerBirthday(customerId: string, month: number, day: number): Promise<CustomerBirthdaySaveOutcome> {
  const { data, error } = await supabaseAdmin.rpc("customer_save_birthday", { p_customer: customerId, p_month: month, p_day: day });
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (error) throw new Error("birthday_save_failed");
  return (data as { outcome: CustomerBirthdaySaveOutcome }).outcome;
}

// ── Issuance ────────────────────────────────────────────────────────────────

export type IssueOutcome = "issued" | "exists" | "stale" | "suspended" | "no_birthday" | "inactive" | "email_used" | "code_taken" | "not_eligible";
export type IssueResult = { outcome: IssueOutcome; couponId?: string | null; rewardId?: string | null; decision?: BirthdayRewardDecision };

function addDaysIso(now: Date, days: number): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

async function callIssue(s: BirthdaySettings, d: Extract<BirthdayRewardDecision, { eligible: true }>, source: "automatic" | "admin", actor: string, now: Date): Promise<IssueResult> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data, error } = await supabaseAdmin.rpc("issue_birthday_reward", {
      p_customer: s.customer_id,
      p_year: d.rewardYear,
      p_month: s.birth_month,
      p_day: s.birth_day,
      p_expected_updated_at: s.birthday_updated_at,
      p_occurrence: isoDate(d.occurrence),
      p_code: birthdayCouponCode((n) => randomBytes(n)),
      p_discount: BIRTHDAY_REWARD_USD,
      p_ends_at: addDaysIso(now, REWARD_VALID_DAYS),
      p_source: source,
      p_basis: d.basis,
      p_actor: actor,
    });
    if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
    if (error) throw new Error(`birthday_issue_failed:${error.code ?? ""}`);
    const r = data as { outcome: IssueOutcome; coupon_id?: string | null; reward_id?: string | null };
    if (r.outcome === "code_taken") continue;
    return { outcome: r.outcome, couponId: r.coupon_id ?? null, rewardId: r.reward_id ?? null, decision: d };
  }
  return { outcome: "code_taken" };
}

/**
 * Email the birthday coupon once, and only to a customer who opted in to
 * "Birthday surprises". Never creates a coupon, never touches its expiry,
 * the issuance date or the birthday. Safe to call again on a retry.
 */
async function notifyOnce(rewardId: string, couponId: string, consent: boolean, now: Date): Promise<"sent" | "skipped" | "failed"> {
  if (!consent) return "skipped";
  const { data: coupon } = await supabaseAdmin.from("coupon_campaigns").select("email_sent_at").eq("id", couponId).maybeSingle();
  if (!coupon || coupon.email_sent_at) return "skipped";
  const r = await sendCouponEmail(couponId, "initial", { actor: "cron", source: "cron", now });
  if (!r.ok) return "failed";
  await supabaseAdmin.from("customer_birthday_rewards").update({ notified_at: r.sentAt }).eq("id", rewardId).is("notified_at", null);
  return "sent";
}

/** Admin "issue now". Still one reward per year; the 10-day rule applies unless waived for that year. */
export async function adminIssueBirthdayReward(customerId: string, actor: string, now = new Date()): Promise<IssueResult> {
  const [s, rewards] = await Promise.all([loadSettings(customerId), loadRewards(customerId)]);
  if (!s || s.birth_month == null || s.birth_day == null) return { outcome: "no_birthday" };
  const years = new Set(rewards.map((r) => r.reward_year));
  const occurrence = adminTargetOccurrence(s.birth_month, s.birth_day, now, years);
  const d = evaluateOccurrence(s, occurrence, years);
  if (!d.eligible) return { outcome: d.reason === "already_issued" ? "exists" : d.reason === "suspended" ? "suspended" : "not_eligible", decision: d };
  const r = await callIssue(s, d, "admin", actor, now);
  if (r.outcome === "issued" && r.rewardId && r.couponId) await notifyOnce(r.rewardId, r.couponId, s.notify_birthday, now);
  return r;
}

export type BirthdayJobResult = { candidates: number; issued: number; notified: number; reconciled: number; skipped: number; failed: number };

/**
 * The automatic issuance, run once a day from the existing coupon job
 * (/api/cron/send-scheduled-coupons). Idempotent: a re-run or a concurrent
 * run finds each year's reward already recorded and only finishes any email
 * that did not go out.
 */
export async function runBirthdayRewardJob(now = new Date()): Promise<BirthdayJobResult> {
  const result: BirthdayJobResult = { candidates: 0, issued: 0, notified: 0, reconciled: 0, skipped: 0, failed: 0 };
  const today = dayNumber(businessDate(now));
  const months = new Set<number>();
  for (let i = 0; i <= ISSUE_LEAD_DAYS; i++) months.add(fromDayNumber(today + i).month);
  const { data, error } = await supabaseAdmin
    .from("customer_settings")
    .select(BIRTHDAY_COLUMNS)
    .not("birth_month", "is", null)
    .in("birth_month", [...months])
    .is("birthday_rewards_suspended_at", null);
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (error) throw new Error("birthday_job_read_failed");
  const rows = (data ?? []) as unknown as BirthdaySettings[];
  if (rows.length === 0) return result;

  const { data: ledger } = await supabaseAdmin
    .from("customer_birthday_rewards")
    .select("id, customer_id, reward_year, coupon_id, notified_at")
    .in("customer_id", rows.map((r) => r.customer_id));
  const byCustomer = new Map<string, { id: string; reward_year: number; coupon_id: string | null; notified_at: string | null }[]>();
  for (const l of (ledger ?? []) as { id: string; customer_id: string; reward_year: number; coupon_id: string | null; notified_at: string | null }[]) {
    byCustomer.set(l.customer_id, [...(byCustomer.get(l.customer_id) ?? []), l]);
  }

  for (const s of rows) {
    const own = byCustomer.get(s.customer_id) ?? [];
    const years = new Set(own.map((r) => r.reward_year));
    const next = evaluateNext(s, now, new Set());
    // Retry: this year's reward exists but its email never went out.
    const existing = next ? own.find((r) => r.reward_year === next.rewardYear) : undefined;
    if (existing) {
      if (existing.coupon_id && !existing.notified_at && today <= dayNumber(next!.occurrence)) {
        const n = await notifyOnce(existing.id, existing.coupon_id, s.notify_birthday, now);
        if (n === "sent") result.reconciled++;
        if (n === "failed") result.failed++;
      }
      continue;
    }
    const due = automaticIssueDue(s, now, years);
    if (!due || !due.eligible) continue;
    result.candidates++;
    try {
      const r = await callIssue(s, due, "automatic", "cron:birthday-rewards", now);
      if (r.outcome === "issued" && r.rewardId && r.couponId) {
        result.issued++;
        const n = await notifyOnce(r.rewardId, r.couponId, s.notify_birthday, now);
        if (n === "sent") result.notified++;
        if (n === "failed") result.failed++;
      } else {
        result.skipped++;
      }
    } catch (err) {
      console.error("[birthday-rewards] issuance failed", { customer: s.customer_id, err: err instanceof Error ? err.message : String(err) });
      result.failed++;
    }
  }
  return result;
}

// ── Admin ───────────────────────────────────────────────────────────────────

export type AdminBirthdayAction = "correct" | "lock" | "suspend" | "restore" | "override";

export async function runAdminBirthdayAction(
  customerId: string,
  action: AdminBirthdayAction,
  opts: { reason: string; actor: string; month?: number; day?: number; year?: number | null },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const { error } = await supabaseAdmin.rpc("admin_birthday_action", {
    p_customer: customerId,
    p_action: action,
    p_reason: opts.reason,
    p_actor: opts.actor,
    p_month: opts.month ?? null,
    p_day: opts.day ?? null,
    p_year: opts.year ?? null,
  });
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (!error) return { ok: true };
  if (error.message?.includes("customer_not_found")) return { ok: false, status: 404, error: "Customer not found." };
  if (error.message?.includes("reason_required")) return { ok: false, status: 400, error: "Please give a reason." };
  if (error.code === "23514") return { ok: false, status: 400, error: "That isn't a valid date." };
  return { ok: false, status: 500, error: "Could not update the birthday." };
}

export type AdminBirthdayState = {
  settings: BirthdaySettings | null;
  lock: BirthdayLockState;
  current: BirthdayRewardDecision | null;
  nextEligible: CalendarDate | null;
  rewards: (BirthdayRewardRow & { coupon: { code: string; status: string; ends_at: string | null; email_sent_at: string | null } | null })[];
  history: { at: string; actor: string; action: string; previous: unknown; next: unknown; reason: string | null }[];
};

const HISTORY_ACTIONS = [
  "customer.birthday_added", "customer.birthday_changed", "customer.birthday_cleared", "customer.birthday_change_refused", "customer.birthday_change_requested",
  "admin.birthday_correct", "admin.birthday_lock", "admin.birthday_suspend", "admin.birthday_restore", "admin.birthday_override",
  "birthday_reward.issued",
];

export async function getAdminBirthdayState(customerId: string, now = new Date()): Promise<AdminBirthdayState> {
  const [s, rewards, audit] = await Promise.all([
    loadSettings(customerId),
    loadRewards(customerId),
    supabaseAdmin.from("audit_logs").select("created_at, actor_user_id, action, previous_value, new_value, metadata")
      .eq("entity_type", "customer").eq("entity_id", customerId).in("action", HISTORY_ACTIONS)
      .order("created_at", { ascending: false }).limit(50),
  ]);
  const years = new Set(rewards.map((r) => r.reward_year));
  const couponIds = rewards.map((r) => r.coupon_id).filter((x): x is string => !!x);
  const coupons = new Map<string, { code: string; status: string; ends_at: string | null; email_sent_at: string | null }>();
  if (couponIds.length) {
    const [{ data }, counts] = await Promise.all([
      supabaseAdmin.from("coupon_campaigns").select("id, code, active, starts_at, ends_at, max_total_redemptions, email_sent_at, scheduled_send_at").in("id", couponIds),
      getRedemptionCounts(couponIds),
    ]);
    for (const c of (data ?? []) as Record<string, unknown>[]) {
      const status = getCouponEffectiveStatus({
        active: !!c.active,
        starts_at: (c.starts_at as string) ?? null,
        ends_at: (c.ends_at as string) ?? null,
        max_total_redemptions: (c.max_total_redemptions as number) ?? null,
        redemption_count: counts[c.id as string] ?? 0,
      }, now);
      coupons.set(c.id as string, { code: c.code as string, status, ends_at: (c.ends_at as string) ?? null, email_sent_at: (c.email_sent_at as string) ?? null });
    }
  }
  return {
    settings: s,
    lock: birthdayLockState(
      { birth_month: s?.birth_month ?? null, birth_day: s?.birth_day ?? null, birthday_first_provided_at: s?.birthday_first_provided_at ?? null, birthday_locked_at: s?.birthday_locked_at ?? null },
      now,
      rewards.length > 0,
    ),
    current: s ? evaluateNext(s, now, years) : null,
    nextEligible: s ? nextEligibleOccurrence(s, now, years) : null,
    rewards: rewards.map((r) => ({ ...r, coupon: r.coupon_id ? coupons.get(r.coupon_id) ?? null : null })),
    history: ((audit.data ?? []) as Record<string, unknown>[]).map((a) => ({
      at: a.created_at as string,
      actor: a.actor_user_id as string,
      action: a.action as string,
      previous: a.previous_value,
      next: a.new_value,
      reason: ((a.metadata as Record<string, unknown> | null)?.reason as string | undefined) ?? null,
    })),
  };
}
