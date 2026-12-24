/**
 * Birthday rewards — SERVER-ONLY. Rules live in ./birthday-rewards.ts; the
 * database (migration_158) enforces the lock and the once-per-year rule under
 * row locks, so concurrent requests and job retries cannot double-issue.
 */
import { randomBytes } from "node:crypto";
import { supabaseAdmin } from "../supabase-admin";
import { getRedemptionCounts, sendCouponEmail } from "../coupon-lifecycle";
import { getCouponEffectiveStatus } from "../coupon-status";
import { logAudit } from "../audit";
import {
  ADMIN_LATE_ISSUE_DAYS, adminTargetOccurrence, automaticIssueDue, birthdayCouponCode, birthdayLockState, businessDate, dayNumber,
  evaluateNext, evaluateOccurrence, fromDayNumber, isoDate, nextEligibleOccurrence, recoveryDue,
  type BirthdayLockState, type BirthdayRewardDecision, type BirthdayRewardInput, type BirthdayRewardSettings, type CalendarDate,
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

// ── Reward settings (migration_159) ─────────────────────────────────────────

export async function getRewardSettings(): Promise<BirthdayRewardSettings & { updated_at: string | null; updated_by: string | null }> {
  const { data, error } = await supabaseAdmin
    .from("birthday_reward_settings")
    .select("discount_type, discount_value, minimum_order_amount, issue_lead_days, valid_days, updated_at, updated_by")
    .eq("id", 1)
    .maybeSingle();
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (error) throw new Error("birthday_settings_read_failed");
  if (!data) throw new BirthdayRulesUnavailable();
  return {
    discount_type: data.discount_type as "fixed" | "percent",
    discount_value: Number(data.discount_value),
    minimum_order_amount: data.minimum_order_amount == null ? null : Number(data.minimum_order_amount),
    issue_lead_days: Number(data.issue_lead_days),
    valid_days: Number(data.valid_days),
    updated_at: (data.updated_at as string) ?? null,
    updated_by: (data.updated_by as string) ?? null,
  };
}

/** Admin change; affects coupons issued from now on only (each coupon carries its own terms). */
export async function updateRewardSettings(v: BirthdayRewardSettings, reason: string, actor: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const { error } = await supabaseAdmin.rpc("admin_update_birthday_reward_settings", {
    p_discount_type: v.discount_type,
    p_discount_value: v.discount_value,
    p_minimum: v.minimum_order_amount,
    p_lead_days: v.issue_lead_days,
    p_valid_days: v.valid_days,
    p_reason: reason,
    p_actor: actor,
  });
  if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
  if (!error) return { ok: true };
  if (error.code === "23514") return { ok: false, status: 400, error: "Those settings aren't allowed." };
  return { ok: false, status: 500, error: "Could not save the settings." };
}

// ── Issuance ────────────────────────────────────────────────────────────────

async function callIssue(s: BirthdaySettings, d: Extract<BirthdayRewardDecision, { eligible: true }>, source: "automatic" | "admin", actor: string): Promise<IssueResult> {
  for (let attempt = 0; attempt < 4; attempt++) {
    // Amount, minimum and expiry come from birthday_reward_settings inside the database.
    const { data, error } = await supabaseAdmin.rpc("issue_birthday_reward", {
      p_customer: s.customer_id,
      p_year: d.rewardYear,
      p_month: s.birth_month,
      p_day: s.birth_day,
      p_expected_updated_at: s.birthday_updated_at,
      p_occurrence: isoDate(d.occurrence),
      p_code: birthdayCouponCode((n) => randomBytes(n)),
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

/** How far ahead of the app's clock a just-issued coupon's start may be (database now() and clock skew). */
const ISSUE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * The database stamps a new coupon's starts_at with its own now(), which is a
 * moment after `now` was read for this request, so the coupon would look
 * "scheduled" and the send would be refused. Send as of its start when that is
 * only moments ahead; a coupon that genuinely starts later is left alone.
 */
function sendTime(now: Date, coupon: { starts_at?: string | null; coupon_purpose?: string | null }): Date {
  // Only birthday coupons, which the database starts at issuance; any other coupon's schedule is never moved.
  if (coupon.coupon_purpose !== "birthday") return now;
  const start = coupon.starts_at ? Date.parse(coupon.starts_at) : NaN;
  if (!Number.isFinite(start) || start <= now.getTime() || start - now.getTime() > ISSUE_CLOCK_TOLERANCE_MS) return now;
  return new Date(start);
}

/**
 * Email the birthday coupon once, and only to a customer who opted in to
 * "Birthday surprises". Never creates a coupon, never touches its expiry,
 * the issuance date or the birthday. Safe to call again on a retry.
 */
async function notifyOnce(rewardId: string, couponId: string, consent: boolean, now: Date): Promise<"sent" | "skipped" | "failed"> {
  if (!consent) return "skipped";
  const { data: coupon } = await supabaseAdmin.from("coupon_campaigns").select("email_sent_at, starts_at, coupon_purpose").eq("id", couponId).maybeSingle();
  if (!coupon || coupon.email_sent_at) return "skipped";
  const r = await sendCouponEmail(couponId, "initial", { actor: "cron", source: "cron", now: sendTime(now, coupon) });
  if (!r.ok) {
    console.error("[birthday-rewards] email not sent; retried on the next run", { couponId, status: r.status, error: r.error });
    return "failed";
  }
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
  const r = await callIssue(s, d, "admin", actor);
  if (r.outcome === "issued" && r.rewardId && r.couponId) await notifyOnce(r.rewardId, r.couponId, s.notify_birthday, now);
  return r;
}

export type BirthdayJobResult = {
  scanned: number; candidates: number; issued: number; notified: number; reconciled: number; skipped: number; failed: number;
  pages: number;
  /** Of `issued`: birthdays that had already passed (missed runs), caught up. */
  recovered: number;
  /** Email fingerprints re-linked by reconcile_birthday_reward_identities. */
  identitiesRelinked: number;
  /** True when the time budget ran out: the rest is picked up by the next run (still inside the issue window). */
  incomplete: boolean;
};

export const BIRTHDAY_JOB_PAGE_SIZE = 500;
/** audit_logs action recorded once per run; the earliest one bounds catch-up. */
export const BIRTHDAY_JOB_RUN_ACTION = "birthday_reward.job_run";
type LedgerLite = { id: string; customer_id: string; reward_year: number; coupon_id: string | null; notified_at: string | null; occurrence_date: string | null };

function isoDay(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return dayNumber({ year: y, month: m, day: d });
}

/** First recorded run of the automatic job, or null if it has never run (or the log can't be read). */
async function automaticCoverageStart(): Promise<CalendarDate | null> {
  const { data, error } = await supabaseAdmin
    .from("audit_logs").select("created_at").eq("action", BIRTHDAY_JOB_RUN_ACTION)
    .order("created_at", { ascending: true }).limit(1);
  if (error) { console.error("[birthday-rewards] run history unreadable; no catch-up this run", { code: error.code }); return null; }
  const first = (data as { created_at: string }[] | null)?.[0];
  return first ? businessDate(new Date(first.created_at)) : null;
}

/**
 * The automatic issuance, run once a day from the existing coupon job
 * (/api/cron/send-scheduled-coupons).
 *
 * - Pages through every candidate in customer_id order (keyset pagination,
 *   BIRTHDAY_JOB_PAGE_SIZE at a time), so no row limit can skip anyone and
 *   the order is deterministic.
 * - Each customer is handled on its own: a failure is counted and logged and
 *   the job moves on.
 * - Idempotent: a re-run, a concurrent run or a catch-up after a missed day
 *   finds that year's reward already recorded (database uniqueness) and only
 *   finishes an email that did not go out. A customer missed one day is
 *   picked up the next, any day up to the birthday.
 * - Catches up: an eligible birthday that passed in the last
 *   ADMIN_LATE_ISSUE_DAYS days with no reward (every run in its window was
 *   missed or failed) is issued late, but only if its window opened after the
 *   job's first recorded run, so nothing from before launch is back-filled.
 * - First re-links every rewarded customer's current email addresses
 *   (repairs any identity link a trigger could not make).
 * - Records each run in audit_logs (BIRTHDAY_JOB_RUN_ACTION) with its counts.
 * - Stops cleanly at the time budget and reports incomplete = true.
 */
export async function runBirthdayRewardJob(
  now = new Date(),
  opts: { pageSize?: number; deadlineMs?: number } = {},
): Promise<BirthdayJobResult> {
  const result: BirthdayJobResult = {
    scanned: 0, candidates: 0, issued: 0, notified: 0, reconciled: 0, skipped: 0, failed: 0, pages: 0,
    recovered: 0, identitiesRelinked: 0, incomplete: false,
  };
  const pageSize = opts.pageSize ?? BIRTHDAY_JOB_PAGE_SIZE;
  const deadline = opts.deadlineMs ?? Date.now() + 240_000;
  const { issue_lead_days: lead } = await getRewardSettings();
  const today = dayNumber(businessDate(now));
  const months = new Set<number>();
  // Upcoming window, plus the last ADMIN_LATE_ISSUE_DAYS days for catch-up.
  for (let i = -ADMIN_LATE_ISSUE_DAYS; i <= lead; i++) months.add(fromDayNumber(today + i).month);

  const relink = await supabaseAdmin.rpc("reconcile_birthday_reward_identities", { p_since_year: businessDate(now).year - 1 });
  if (isMissingSchema(relink.error)) throw new BirthdayRulesUnavailable();
  if (relink.error) console.error("[birthday-rewards] identity reconcile failed; retried next run", { code: relink.error.code });
  else result.identitiesRelinked = Number(relink.data ?? 0);
  const coveredSince = await automaticCoverageStart();

  let after: string | null = null;
  for (;;) {
    if (Date.now() > deadline) { result.incomplete = true; break; }
    let q = supabaseAdmin
      .from("customer_settings")
      .select(BIRTHDAY_COLUMNS)
      .not("birth_month", "is", null)
      .in("birth_month", [...months])
      .is("birthday_rewards_suspended_at", null)
      .order("customer_id", { ascending: true })
      .limit(pageSize);
    if (after) q = q.gt("customer_id", after);
    const { data, error } = await q;
    if (isMissingSchema(error)) throw new BirthdayRulesUnavailable();
    if (error) {
      console.error("[birthday-rewards] page read failed; the rest runs next time", { after, code: error.code });
      result.failed++;
      result.incomplete = true;
      break;
    }
    const rows = (data ?? []) as unknown as BirthdaySettings[];
    if (rows.length === 0) break;
    result.pages++;
    result.scanned += rows.length;
    after = rows[rows.length - 1].customer_id;

    const { data: ledger, error: ledgerErr } = await supabaseAdmin
      .from("customer_birthday_rewards")
      .select("id, customer_id, reward_year, coupon_id, notified_at, occurrence_date")
      .in("customer_id", rows.map((r) => r.customer_id));
    if (ledgerErr) {
      // Without the ledger we can't tell retries apart; the database would still
      // refuse duplicates, but skip this page and let the next run handle it.
      console.error("[birthday-rewards] ledger read failed; page skipped", { code: ledgerErr.code });
      result.failed += rows.length;
      result.incomplete = true;
      continue;
    }
    const byCustomer = new Map<string, LedgerLite[]>();
    for (const l of (ledger ?? []) as LedgerLite[]) byCustomer.set(l.customer_id, [...(byCustomer.get(l.customer_id) ?? []), l]);

    for (const s of rows) {
      if (Date.now() > deadline) { result.incomplete = true; break; }
      try {
        const own = byCustomer.get(s.customer_id) ?? [];
        // Retry: a reward whose email never went out, until ADMIN_LATE_ISSUE_DAYS after its birthday.
        for (const l of own) {
          if (!l.coupon_id || l.notified_at || !l.occurrence_date) continue;
          if (today > isoDay(l.occurrence_date) + ADMIN_LATE_ISSUE_DAYS) continue;
          const n = await notifyOnce(l.id, l.coupon_id, s.notify_birthday, now);
          if (n === "sent") result.reconciled++;
          if (n === "failed") result.failed++;
        }
        const issuedYears = new Set(own.map((r) => r.reward_year));
        const due = automaticIssueDue(s, now, issuedYears, lead);
        const late = due ? null : recoveryDue(s, now, issuedYears, lead, coveredSince);
        const decision = due ?? late;
        if (!decision || !decision.eligible) continue;
        result.candidates++;
        const r = await callIssue(s, decision, "automatic", late ? "cron:birthday-rewards:catch-up" : "cron:birthday-rewards");
        if (r.outcome === "issued" && r.rewardId && r.couponId) {
          result.issued++;
          if (late) result.recovered++;
          const n = await notifyOnce(r.rewardId, r.couponId, s.notify_birthday, now);
          if (n === "sent") result.notified++;
          if (n === "failed") result.failed++;
        } else {
          result.skipped++;
        }
      } catch (err) {
        if (err instanceof BirthdayRulesUnavailable) throw err;
        console.error("[birthday-rewards] customer failed", { customer: s.customer_id, err: err instanceof Error ? err.message : String(err) });
        result.failed++;
      }
    }
    if (result.incomplete || rows.length < pageSize) break;
  }
  if (result.incomplete) console.warn("[birthday-rewards] stopped early; remaining customers are processed on the next run", { after });
  if (result.failed > 0) console.error("[birthday-rewards] run finished with failures; they are retried on the next run", { failed: result.failed });
  await logAudit({
    actorUserId: "cron:birthday-rewards", action: BIRTHDAY_JOB_RUN_ACTION, entityType: "job", entityId: "birthday_rewards",
    newValue: { ...result, business_date: isoDate(businessDate(now)), covered_since: coveredSince ? isoDate(coveredSince) : null },
  });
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
  rewardSettings: BirthdayRewardSettings;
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
  const [s, rewards, audit, cfg] = await Promise.all([
    loadSettings(customerId),
    loadRewards(customerId),
    supabaseAdmin.from("audit_logs").select("created_at, actor_user_id, action, previous_value, new_value, metadata")
      .eq("entity_type", "customer").eq("entity_id", customerId).in("action", HISTORY_ACTIONS)
      .order("created_at", { ascending: false }).limit(50),
    getRewardSettings(),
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
    current: s ? evaluateNext(s, now, years, cfg.issue_lead_days) : null,
    rewardSettings: cfg,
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
