import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { sendCouponEmail } from "@/lib/coupon-lifecycle";
import { phase2AccountFeature } from "@/lib/customer-platform/flags";
import { runBirthdayRewardJob, type BirthdayJobResult } from "@/lib/customer-platform/birthday-rewards-server";

// GET /api/cron/send-scheduled-coupons
// Called by Vercel Cron hourly — handles three jobs:
//   1. Scheduled initial sends (scheduled_send_at has passed, email_sent_at is null)
//   2. Reminder 1 — 30 days after email_sent_at, if unredeemed
//   3. Reminder 2 — 60 days after email_sent_at, if unredeemed ("expiring soon" email)
//   4. Birthday rewards (Phase 2.1, when "birthday" and "birthday_rewards" are
//      both in CUSTOMER_PHASE2_FEATURES): issue + email each eligible customer's
//      coupon 7 days before their birthday. Idempotent — see birthday-rewards-server.ts.
//
// Every send goes through sendCouponEmail, so the cron obeys the same
// eligibility rules as the admin modal (no reminders for expired, inactive or
// fully redeemed coupons), shares its duplicate-send guard, and never changes
// a coupon's expiration. email_sent_at is the FIRST initial send — resends no
// longer overwrite it, so the reminder schedule doesn't reset.
// Room for the birthday step's bounded batches; it stops itself well before this.
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  const authHeader = req.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const results = { scheduled: 0, reminder1: 0, reminder2: 0, skipped: 0, failed: 0 };

  // ── 1. Scheduled initial sends ──────────────────────────────────────────────
  const { data: scheduled } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("id, code, customer_email, coupon_purpose, discount_type, discount_value, ends_at")
    .not("customer_email", "is", null)
    .not("coupon_purpose", "is", null)
    .not("scheduled_send_at", "is", null)
    .is("email_sent_at", null)
    .lte("scheduled_send_at", now.toISOString());

  for (const c of scheduled ?? []) {
    const r = await sendCouponEmail(c.id, "initial", { actor: "cron", source: "cron", now });
    if (r.ok) results.scheduled++;
    else if (r.status === 409) results.skipped++;
    else results.failed++;
  }

  // ── Helper: get redeemed campaign IDs ──────────────────────────────────────
  async function getRedeemedIds(ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const { data } = await supabaseAdmin
      .from("coupon_redemptions")
      .select("campaign_id")
      .in("campaign_id", ids)
      .neq("status", "cancelled");
    return new Set((data ?? []).map((r) => r.campaign_id));
  }

  // ── 2. Reminder 1 — 30 days after initial send ─────────────────────────────
  const reminder1Cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: r1Candidates } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("id, code, customer_email, coupon_purpose, discount_type, discount_value, ends_at")
    .not("customer_email", "is", null)
    .not("email_sent_at", "is", null)
    .or("coupon_purpose.is.null,coupon_purpose.neq.birthday") // 30-day birthday coupons get no 30/60-day reminders
    .is("reminder1_sent_at", null)
    .lte("email_sent_at", reminder1Cutoff)
    .gt("ends_at", now.toISOString()); // still valid

  if (r1Candidates?.length) {
    const redeemed = await getRedeemedIds(r1Candidates.map((c) => c.id));
    for (const c of r1Candidates) {
      if (redeemed.has(c.id)) continue;
      const r = await sendCouponEmail(c.id, "reminder", { actor: "cron", source: "cron", now });
      if (r.ok) results.reminder1++;
      else if (r.status === 409) results.skipped++;
      else results.failed++;
    }
  }

  // ── 3. Reminder 2 — 60 days after initial send ─────────────────────────────
  const reminder2Cutoff = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000).toISOString();
  const { data: r2Candidates } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("id, code, customer_email, coupon_purpose, discount_type, discount_value, ends_at")
    .not("customer_email", "is", null)
    .not("email_sent_at", "is", null)
    .or("coupon_purpose.is.null,coupon_purpose.neq.birthday") // 30-day birthday coupons get no 30/60-day reminders
    .not("reminder1_sent_at", "is", null)
    .is("reminder2_sent_at", null)
    .lte("email_sent_at", reminder2Cutoff)
    .gt("ends_at", now.toISOString()); // still valid

  if (r2Candidates?.length) {
    const redeemed = await getRedeemedIds(r2Candidates.map((c) => c.id));
    for (const c of r2Candidates) {
      if (redeemed.has(c.id)) continue;
      const r = await sendCouponEmail(c.id, "expiring_soon", { actor: "cron", source: "cron", now });
      if (r.ok) results.reminder2++;
      else if (r.status === 409) results.skipped++;
      else results.failed++;
    }
  }

  // ── 4. Birthday rewards ────────────────────────────────────────────────────
  let birthday: BirthdayJobResult | "off" | "error" = "off";
  if (phase2AccountFeature("birthday") && phase2AccountFeature("birthday_rewards")) {
    try {
      birthday = await runBirthdayRewardJob(now, { deadlineMs: startedAt + 250_000 });
    } catch (err) {
      console.error("[send-scheduled-coupons] birthday rewards failed:", err instanceof Error ? err.message : err);
      birthday = "error";
    }
  }

  return NextResponse.json({ ...results, birthday });
}
